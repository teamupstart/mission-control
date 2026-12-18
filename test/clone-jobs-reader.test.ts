import assert from "node:assert/strict";
import test from "node:test";

import type { RepoCloneJob } from "../src/shared/repo-clone.ts";
import { createCloneJobsReader } from "../src/web/lib/clone-jobs-reader.ts";

type Answer = { ok: true; value: { jobs: RepoCloneJob[] } } | { ok: false };

function job(id: string, state: RepoCloneJob["state"], percent: number | null = null): RepoCloneJob {
  return {
    id,
    owner: "ada",
    name: "widgets",
    directory: "/home/ada/code",
    destination: "/home/ada/code/widgets",
    state,
    percent,
    phaseText: "",
    trust: "none",
    trusted: false,
    trustError: null,
    error: null,
    agentConfig: [],
    requestIds: [],
    startedAt: 1,
    endedAt: null,
  };
}

/** A read the test answers by hand, so it chooses which of two requests lands first. */
function deferred(): { promise: Promise<Answer>; answer(value: Answer): void } {
  let answer!: (value: Answer) => void;
  const promise = new Promise<Answer>((done) => {
    answer = done;
  });
  return { promise, answer };
}

/** A reader whose reads are the queue of promises the test hands it, and a log of what it published. */
function harness(reads: Promise<Answer>[]): { request(): Promise<void>; published: string[][] } {
  const published: string[][] = [];
  const queue = [...reads];
  const reader = createCloneJobsReader({
    read: () => queue.shift() ?? Promise.resolve({ ok: false }),
    publish: (jobs) => published.push(jobs.map((entry) => `${entry.id}:${entry.state}:${entry.percent}`)),
  });
  return { request: () => reader.request(), published };
}

test("each request re-reads, so a revision change shows the job's new state", async () => {
  const { request, published } = harness([
    Promise.resolve({ ok: true, value: { jobs: [job("a", "cloning", 40)] } }),
    Promise.resolve({ ok: true, value: { jobs: [job("a", "done", 100)] } }),
  ]);
  await request();
  assert.deepEqual(published.at(-1), ["a:cloning:40"]);
  // The stream says the job moved: the next request shows where it is now.
  await request();
  assert.deepEqual(published, [["a:cloning:40"], ["a:done:100"]]);
});

test("when reads finish out of order, the newest request's answer is the one kept", async () => {
  const older = deferred();
  const newer = deferred();
  const { request, published } = harness([older.promise, newer.promise]);

  const first = request();
  const second = request();
  // The newer read answers first; the older one answers last with the earlier state.
  newer.answer({ ok: true, value: { jobs: [job("a", "done", 100)] } });
  await second;
  older.answer({ ok: true, value: { jobs: [job("a", "cloning", 10)] } });
  await first;

  assert.deepEqual(published, [["a:done:100"]], "the late, older answer was dropped");
});

test("an older read that answers before a newer one is still replaced by the newer one", async () => {
  const older = deferred();
  const newer = deferred();
  const { request, published } = harness([older.promise, newer.promise]);

  const first = request();
  const second = request();
  // The older request is no longer the newest, so even answering first it publishes nothing.
  older.answer({ ok: true, value: { jobs: [job("a", "cloning", 10)] } });
  await first;
  newer.answer({ ok: true, value: { jobs: [job("a", "cloning", 60)] } });
  await second;

  assert.deepEqual(published, [["a:cloning:60"]]);
});

test("a failed read keeps what is shown, and the next good read replaces it", async () => {
  const { request, published } = harness([
    Promise.resolve({ ok: true, value: { jobs: [job("a", "cloning", 40)] } }),
    Promise.resolve({ ok: false }),
    Promise.resolve({ ok: true, value: { jobs: [job("a", "done", 100)] } }),
  ]);
  await request();
  await request();
  // The failed read published nothing, so the consumer is still showing the earlier state.
  assert.deepEqual(published, [["a:cloning:40"]]);
  await request();
  assert.deepEqual(published, [["a:cloning:40"], ["a:done:100"]]);
});

test("a failed newer read does not let an older answer in behind it", async () => {
  const older = deferred();
  const { request, published } = harness([older.promise, Promise.resolve({ ok: false })]);
  const first = request();
  await request();
  older.answer({ ok: true, value: { jobs: [job("a", "cloning", 10)] } });
  await first;
  assert.deepEqual(published, [], "the older answer belongs to a superseded request");
});
