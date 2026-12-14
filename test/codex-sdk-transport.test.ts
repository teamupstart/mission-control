import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, promises, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LlmSpendReport } from "../src/shared/llm-spend.ts";

import { codexRunner, configureCodexRunnerTransport } from "../src/server/llm/codex.ts";
import { killLiveCodexSdkRuns, runCodexSdkOneShot, runWithProviderEvents } from "../src/server/llm/codex-sdk.ts";
import { ProviderFailure } from "../src/server/llm/provider-failure.ts";
import { setLlmSpendSink } from "../src/server/llm/spend.ts";
import { tempDir, testTempRoot } from "./temp-root.mjs";
import { withProcessEnv } from "./helpers/process-env.ts";
import { liveRun, LiveRunDraining } from "../src/server/live-run.ts";

/**
 * What is at stake: this transport is a PARSING change, not a fetching one. `@openai/codex-sdk`
 * spawns the same `codex` executable the exec path does - `spawn(this.executablePath, …)` in its
 * own `CodexExec` - so the two differ in how a reply is decoded and in nothing else.
 *
 * That makes one option load-bearing rather than cosmetic. The SDK declares a dependency on
 * `@openai/codex`, so installing it puts a SECOND copy of the CLI in `node_modules`, at a
 * different version from the operator's configured binary. Left to resolve for itself the SDK
 * would run that bundled copy, and the transport toggle would silently change which executable
 * runs - a different version, different flags, different auth. Pinning `codexPathOverride` to
 * the same path the exec transport spawns is what keeps the choice honest, and it is the one
 * thing here that cannot be verified by reading types.
 */

test("the sdk transport drives the operator's configured binary, not the SDK's bundled copy", async () => {
  let sawPath: string | undefined;
  let sawEnv: Record<string, string> | undefined;
  const text = await runCodexSdkOneShot(
    "name this task",
    "/opt/homebrew/bin/codex",
    { model: "gpt-5.6-luna" },
    {
      createClient: ({ codexPathOverride, env }) => {
        sawPath = codexPathOverride;
        sawEnv = env;
        return {
          startThread: () => ({
            run: async () => ({ finalResponse: '{"title":"Fix the parser"}' }),
          }),
        };
      },
    },
  );

  assert.equal(
    sawPath,
    "/opt/homebrew/bin/codex",
    "the SDK must be pinned to the configured codex, or the two transports run different binaries",
  );
  assert.equal(text.text, '{"title":"Fix the parser"}');
  assert.ok(sawEnv?.MISSION_HOME);
  assert.notEqual(sawEnv?.MISSION_HOME, process.env.MISSION_HOME);
  assert.equal(sawEnv?.FLEET_HOME, undefined);
  assert.equal(sawEnv?.HARNESS_HOME, undefined);
  assert.equal(
    existsSync(sawEnv!.MISSION_HOME!),
    false,
    "the one-shot releases its disposable state home after the SDK turn settles",
  );
});

test("the sdk transport passes a caller's effort as the thread's reasoning effort, and only then", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const deps = {
    createClient: () => ({
      startThread: (options: Record<string, unknown>) => {
        seen.push(options);
        return { run: async () => ({ finalResponse: "ok" }) };
      },
    }),
  };
  await runCodexSdkOneShot("review", "/opt/homebrew/bin/codex", { model: "gpt-6-sol", effort: "high" }, deps);
  await runCodexSdkOneShot("review", "/opt/homebrew/bin/codex", { model: "gpt-6-sol" }, deps);
  assert.equal(seen[0]?.modelReasoningEffort, "high");
  assert.equal("modelReasoningEffort" in (seen[1] ?? {}), false);
});

test("the SDK rechecks admission before the first streamed turn event", async t => {
  let admitting = true;
  let started = false;
  let reads = 0;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  await assert.rejects(runCodexSdkOneShot("prepared before expiry", "/bin/codex", {}, {
    createClient: () => ({
      startThread: () => ({
        run: async () => { throw new Error("expected streamed transport"); },
        async runStreamed() {
          await Promise.resolve();
          admitting = false;
          return {
            events: (async function* () {
              reads++;
              yield { type: "turn.completed", usage: {} };
            })(),
          };
        },
      }),
    }),
  }, () => { started = true; }), LiveRunDraining);
  assert.equal(started, false);
  assert.equal(reads, 0);
});

test("the pinned SDK cannot spawn after expiry during output schema preparation", async t => {
  const dir = tempDir("codex-schema-drain-");
  const executable = join(dir, "codex");
  const launchMarker = join(dir, "launched");
  writeFileSync(executable, `#!/bin/sh\ntouch "${launchMarker}"\n`, { mode: 0o700 });
  let admitting = true;
  let started = false;
  let schemaPath: string | undefined;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const writeFile = promises.writeFile;
  t.mock.method(promises, "writeFile", async (...args: Parameters<typeof writeFile>) => {
    await writeFile(...args);
    const [path] = args;
    if (typeof path === "string" && dirname(path).includes("codex-output-schema-")) {
      schemaPath = path;
      admitting = false;
    }
  });
  await assert.rejects(runCodexSdkOneShot("prepared before expiry", executable, {
    schema: { type: "object", properties: { title: { type: "string" } } },
  }, undefined, () => { started = true; }), LiveRunDraining);
  assert.equal(started, false);
  assert.equal(existsSync(launchMarker), false);
  assert.ok(schemaPath, "the real SDK prepared its schema before refusing the spawn");
  assert.equal(existsSync(dirname(schemaPath)), false, "the SDK cleaned up its schema directory");
});

test("an empty final response is an error rather than an empty answer", async () => {
  // A caller that parses this text would otherwise get "" and report a parse miss, which reads
  // as a model that answered badly rather than a transport that returned nothing.
  await assert.rejects(
    () =>
      runCodexSdkOneShot("x", "/bin/codex", {}, {
        createClient: () => ({
          startThread: () => ({ run: async () => ({ finalResponse: "   " }) }),
        }),
      }),
    /no final response/i,
  );
});

test("the Codex SDK resumes the captured review ID with the original tool restrictions", async () => {
  const id = "611f74f7-30c1-4ae9-b2c4-25f99393896f";
  const usage = (input: number) => ({ input_tokens: input, output_tokens: 1, cached_input_tokens: 0 });
  const reports: [string, number][] = [];
  const previousSink = setLlmSpendSink(report => reports.push([report.runId, report.models[0]!.input]));
  let posture: unknown;
  const restore = configureCodexRunnerTransport(() => "sdk", {
    createClient: () => ({
      startThread(options) {
        posture = options;
        return { id, run: async () => ({ finalResponse: "rejected", usage: usage(20) }) };
      },
      resumeThread(requested, options) {
        assert.equal(requested, id);
        assert.deepEqual(options, posture);
        return { id, run: async () => ({ finalResponse: "corrected", usage: usage(5) }) };
      },
    }),
  });
  try {
    await withProcessEnv({ MISSION_CODEX_BIN: process.execPath }, async () => {
      let captured: string | undefined;
      await codexRunner.run("frozen review", { role: "inspector:review", reviewConversation: { capture(value) { captured = value; } } });
      assert.equal(captured, id);
      assert.equal(await codexRunner.run("review correction", { role: "inspector:review", reviewConversation: { resume: captured } }), "corrected");
      assert.deepEqual(reports, [[id, 20], [id + ":correction", 5]]);
    });
  } finally {
    setLlmSpendSink(previousSink);
    restore();
  }
});

test("the Codex SDK accepts a correction when the matching thread ID first appears during execution", async t => {
  const id = "611f74f7-30c1-4ae9-b2c4-25f99393896f";
  const order: string[] = [];
  let reportedId: string | null = null;
  t.after(configureCodexRunnerTransport(() => "sdk", { createClient: () => ({
    startThread() { throw new Error("unexpected fresh thread"); },
    resumeThread(requested) {
      assert.equal(requested, id);
      order.push("prepare");
      return { get id() { return reportedId; }, run: async () => {
        order.push("turn");
        reportedId = id;
        return { finalResponse: "corrected verdict" };
      } };
    },
  }) }));
  assert.ok(codexRunner.withReviewResumeStart);
  const run = codexRunner.withReviewResumeStart(() => { order.push("launch"); });
  await withProcessEnv({ MISSION_CODEX_BIN: process.execPath }, async () => {
    assert.equal(await run("correct the citations", { reviewConversation: { resume: id } }), "corrected verdict");
  });
  assert.deepEqual(order, ["prepare", "launch", "turn"]);
});

const otherThreadId = "afbe2c2f-bf7c-41f1-91a4-8348cd1483ae";
for (const [preparedMatches, completedId, role, title] of [
  [false, otherThreadId, "inspector:review", "the Codex SDK records usage once and rejects a thread mismatch first reported during the resumed turn"],
  [true, otherThreadId, "foreman:review", "the Codex SDK records usage once and rejects a thread that changes ID after a matching prelaunch check"],
  [false, null, "inspector:reply", "the Codex SDK records usage once and rejects a completed correction that never reports a thread ID"],
] as const) test(title, async t => {
  const { recordSpendReport } = await import("../src/server/spend-ledger.ts");
  const { automationSpendSince } = await import("../src/server/db.ts");
  const requestedId = "611f74f7-30c1-4ae9-b2c4-25f99393896f";
  const reports: LlmSpendReport[] = [];
  const previousSink = setLlmSpendSink(report => reports.push(report));
  t.after(() => { setLlmSpendSink(previousSink); });
  const options = { role, model: "gpt-5.6-terra" };
  let turns = 0;
  let preparedIdRead = false;
  t.after(configureCodexRunnerTransport(() => "sdk", { createClient: () => ({
    startThread() {
      return { id: requestedId, run: async () => ({
        finalResponse: "rejected citation", usage: { input_tokens: 20, output_tokens: 2 },
      }) };
    },
    resumeThread(id) {
      assert.equal(id, requestedId);
      return {
        get id() {
          if (turns) return completedId;
          preparedIdRead = true;
          return preparedMatches ? requestedId : null;
        },
        async run() {
          assert.ok(preparedIdRead);
          turns++;
          return {
            usage: { input_tokens: 7, output_tokens: 3 },
            finalResponse: JSON.stringify({ verdict: "pass", summary: "Verified", confidence: 1,
              approvalDetails: { reason: "Reviewed", evidence: [{ kind: "artifact", path: "A1", quote: "ok" }] } }),
          };
        },
      };
    },
  }) }));
  await withProcessEnv({ MISSION_CODEX_BIN: process.execPath }, async () => {
    let captured: string | undefined;
    await codexRunner.run("frozen review", { ...options, reviewConversation: { capture(id) { captured = id; } } });
    assert.equal(captured, requestedId);
    await assert.rejects(codexRunner.run("correct the citations", { ...options, reviewConversation: { resume: captured } }),
      { message: "The provider did not resume the frozen Persona review conversation" });
  });
  assert.equal(turns, 1);
  assert.deepEqual(reports.map(r => [r.runId, r.models[0]!.input, r.models[0]!.output]), [
    [requestedId, 20, 2], [requestedId + ":correction", 7, 3],
  ]);
  for (const report of reports) assert.equal(recordSpendReport(report).kind, "recorded");
  const total = () => automationSpendSince(0).find(row => row.role === options.role);
  const expected = { role: options.role, runs: 2, tokens: 32,
    costUsd: reports.reduce((sum, r) => sum + codexRunner.price(r.models[0]!)!.costUsd, 0) };
  assert.deepEqual(total(), expected);
  for (const report of reports) assert.equal(recordSpendReport(report).kind, "recorded");
  assert.deepEqual(total(), expected);
});

test("a Codex SDK client without resume support refuses the correction before starting a fresh thread", async () => {
  let starts = 0;
  await assert.rejects(runCodexSdkOneShot("correct the citations", "/fake/codex", {
    reviewConversation: { resume: "611f74f7-30c1-4ae9-b2c4-25f99393896f" },
  }, {
    createClient: () => ({
      startThread() {
        starts++;
        return { run: async () => ({ finalResponse: "fresh" }) };
      },
    }),
  }), { message: "This Codex SDK cannot resume the frozen review conversation" });
  assert.equal(starts, 0);
});

test("a Codex repository stream ending without a terminal event preserves the last authentication diagnostic", async () => {
  const diagnostic = "Unexpected status 401 Unauthorized";
  const thread = {
    run: async () => assert.fail("expected the streamed SDK transport"),
    runStreamed: async () => ({
      events: (async function* () {
        yield { type: "error" as const, message: "Reconnecting to provider" };
        yield { type: "error" as const, message: diagnostic };
      })(),
    }),
  };
  await assert.rejects(runWithProviderEvents(thread, "review", {}, "await_terminal"), (error: unknown) => {
    assert.ok(error instanceof ProviderFailure);
    assert.equal(error.kind, "authentication");
    assert.equal(error.message, diagnostic);
    return true;
  });
});

test("an SDK turn.failed event retains provider origin and token exhaustion", async () => {
  const diagnostic = `${"provider detail ".repeat(24)}insufficient_quota`;
  await assert.rejects(
    () => runCodexSdkOneShot("x", "/bin/codex", {}, {
      createClient: () => ({ startThread: () => ({
        run: async () => { assert.fail("streamed path must be used"); },
        runStreamed: async () => ({
          events: (async function* () { yield { type: "turn.failed" as const, error: { message: diagnostic } }; })(),
        }),
      }) }),
    }),
    (error: Error & { kind?: string }) => error.name === "ProviderFailure" && error.kind === "token_exhausted",
  );
});

test("a successful SDK stream returns its final agent message and usage", async () => {
  const usage = { input_tokens: 124, cached_input_tokens: 12, output_tokens: 9 };
  const result = await runCodexSdkOneShot("x", "/bin/codex", {}, {
    createClient: () => ({ startThread: () => ({
      id: "th_stream_success",
      run: async () => { assert.fail("streamed path must be used"); },
      runStreamed: async () => ({
        events: (async function* () {
          yield { type: "item.completed" as const, item: { type: "reasoning", text: "not the answer" } };
          yield { type: "item.completed" as const, item: { type: "agent_message", text: '{"title":"Streamed answer"}' } };
          yield { type: "turn.completed" as const, usage };
        })(),
      }),
    }) }),
  });

  assert.deepEqual(result, {
    text: '{"title":"Streamed answer"}',
    usage,
    threadId: "th_stream_success",
  });
});

test("an SDK stream ending before turn.completed cannot supply a review", async () => {
  await assert.rejects(
    () => runCodexSdkOneShot("x", "/bin/codex", {}, {
      createClient: () => ({ startThread: () => ({
        run: async () => { assert.fail("streamed path must be used"); },
        runStreamed: async () => ({
          events: (async function* () {
            yield { type: "item.completed" as const, item: { type: "agent_message", text: '{"verdict":"pass"}' } };
          })(),
        }),
      }) }),
    }),
    /stream ended before turn\.completed/i,
  );
});

test("a synchronous SDK construction failure still releases its disposable state home", async () => {
  let stateHome = "";
  await assert.rejects(
    () =>
      runCodexSdkOneShot("x", "/bin/codex", {}, {
        createClient: ({ env }) => {
          stateHome = env.MISSION_HOME!;
          throw new Error("constructor failed");
        },
      }),
    /constructor failed/,
  );
  assert.equal(existsSync(stateHome), false);
});

test("the sdk transport refuses what it cannot honour rather than dropping it", async () => {
  // Both are silently unsupported on this path. A caller that attached an image and got an
  // answer about nothing could not tell that the image was never sent.
  await assert.rejects(
    () =>
      runCodexSdkOneShot("x", "/bin/codex", {
        images: [{ path: "/tmp/a.png", bytes: 1, sha256: "x" }] as never,
      }),
    /does not support images/i,
  );
  await assert.rejects(
    () => runCodexSdkOneShot("x", "/bin/codex", { grant: { tools: [], cwd: "/" } as never }),
    /does not support tool grants/i,
  );
});

test("the runner routes to the sdk only when the transport says so", async () => {
  let sdkCalls = 0;
  const restore = configureCodexRunnerTransport(() => "sdk", {
    createClient: () => ({
      startThread: () => ({
        run: async () => {
          sdkCalls += 1;
          return { finalResponse: "routed" };
        },
      }),
    }),
  });
  try {
    await withProcessEnv({ MISSION_CODEX_BIN: process.execPath }, async () => {
      assert.equal(await codexRunner.run("hello"), "routed");
    });
    assert.equal(sdkCalls, 1, "the sdk branch must be the one that ran");
  } finally {
    restore();
  }

  // And with the shipped default installed, the SDK is never constructed at all - the exec
  // path stays exactly what it was for every operator who does not opt in.
  const restoreExec = configureCodexRunnerTransport(() => "exec", {
    createClient: () => {
      assert.fail("the exec transport must not construct the SDK client");
    },
  });
  restoreExec();
});

/**
 * What is at stake, and this is a bug the first version of this transport actually had: a
 * timeout that rejects the WRAPPER promise and leaves `thread.run` executing does not stop
 * anything. The caller degrades to its deterministic tier and moves on - correct - while a
 * real `codex` process keeps running and keeps spending, and because the background jobs on
 * this runner time out routinely against a slow or logged-out provider, every timeout adds
 * another one. The file even claimed the SDK would tear the child down; nothing was.
 *
 * `TurnOptions.signal` is the SDK's supported cancellation. These pin that it is actually
 * passed, actually fired on timeout, and that the abandoned run cannot take the daemon down
 * as an unhandled rejection.
 */
test("a timed-out run is aborted, not merely abandoned", async () => {
  let signal: AbortSignal | undefined;
  let abortedDuringRun = false;

  await assert.rejects(
    () =>
      runCodexSdkOneShot("x", "/bin/codex", { timeoutMs: 30 }, {
        createClient: () => ({
          startThread: () => ({
            id: "th_1",
            run: (_prompt, turnOptions) => {
              signal = turnOptions?.signal;
              // A turn that never settles on its own, which is exactly the hang this guards.
              return new Promise((_resolve, reject) => {
                turnOptions?.signal?.addEventListener("abort", () => {
                  abortedDuringRun = true;
                  reject(new Error("aborted"));
                });
              });
            },
          }),
        }),
      }),
    /timed out/i,
  );

  assert.ok(signal, "the SDK must be given an AbortSignal, or a hung turn cannot be cancelled");
  assert.equal(signal?.aborted, true, "the timeout must fire the abort");
  assert.equal(abortedDuringRun, true, "the run itself must observe the cancellation");

  // The abandoned run rejects after the caller has gone. If that rejection were unobserved it
  // would be an unhandled rejection, which is fatal on this daemon - so give it a turn to land.
  await new Promise((r) => setTimeout(r, 20));
});

test("shutdown aborts every in-flight sdk run", async () => {
  // The runner promises `killLiveRuns` takes every live child with it. SDK turns are held by
  // abort handle rather than by pid, so a shutdown that swept only the spawned set would miss
  // them entirely and leave provider work running past the daemon.
  let aborted = false;
  const pending = runCodexSdkOneShot("x", "/bin/codex", {}, {
    createClient: () => ({
      startThread: () => ({
        id: "th_2",
        run: (_prompt, turnOptions) =>
          new Promise((_resolve, reject) => {
            turnOptions?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          }),
      }),
    }),
  });

  const settled = assert.rejects(() => pending, /aborted/);
  // Let the run register itself before sweeping.
  await new Promise((r) => setTimeout(r, 10));
  killLiveCodexSdkRuns();
  await settled;
  assert.equal(aborted, true, "killLiveRuns must reach the SDK transport");
});

test("usage rides back so an sdk run reaches the spend ledger like an exec one", async () => {
  // Reported rather than dropped: the SDK's `Turn.usage` carries the same field names the exec
  // transport reads off `turn.completed`, so both transports reach one ledger through one
  // reporter. An earlier version discarded this and logged a warning instead, which understated
  // real spend for anyone who switched.
  const result = await runCodexSdkOneShot("x", "/bin/codex", {}, {
    createClient: () => ({
      startThread: () => ({
        id: "th_3",
        run: async () => ({
          finalResponse: "ok",
          usage: { input_tokens: 12414, cached_input_tokens: 0, output_tokens: 9 },
        }),
      }),
    }),
  });

  assert.equal(result.threadId, "th_3");
  assert.deepEqual(result.usage, {
    input_tokens: 12414,
    cached_input_tokens: 0,
    output_tokens: 9,
  });
});

/**
 * What is at stake, and this one is only visible from outside the file: the SDK defaults a
 * thread's working directory to the CURRENT PROCESS's. Both processes that run this - the
 * daemon and the Foreman worker - are started inside a real checkout, so leaving it unset
 * scopes a tool-less run to whatever repository happens to be open, while `codex exec` has
 * always spawned in `tmpdir()`.
 *
 * These calls are not repository-scoped by design. `LlmRunOptions` carries no `cwd` at all;
 * the only `cwd` in the model belongs to `LlmToolGrant`, and this runner declares
 * `sandbox: null` and refuses every grant outright (asserted above). A run that may not be
 * GRANTED a directory must not INHERIT one, which is exactly what an unset default does.
 */
test("an sdk run is pinned to the exec transport's posture, not the process's", async () => {
  let sawThread: Record<string, unknown> | undefined;
  let sawConfig: unknown;
  await runCodexSdkOneShot("x", "/bin/codex", {}, {
    createClient: ({ config }) => {
      sawConfig = config;
      return {
        startThread: (options) => {
          sawThread = options as Record<string, unknown>;
          return { id: "th_5", run: async () => ({ finalResponse: "ok" }) };
        },
      };
    },
  });

  assert.equal(
    sawThread?.workingDirectory,
    testTempRoot(),
    "an unset working directory silently scopes the run to the daemon's own checkout",
  );
  assert.equal(sawThread?.sandboxMode, "read-only");
  assert.equal(sawThread?.approvalPolicy, "never");
  assert.equal(sawThread?.skipGitRepoCheck, true);
  // The exec transport spells these as `-c features.shell_tool=false`. Same posture, and
  // the SDK's spelling for them is a client-level config override rather than a thread one.
  assert.deepEqual(sawConfig, { features: { shell_tool: false, unified_exec: false } });
});

test("a schema run sends the shape, so both transports answer alike", async () => {
  // The SDK's spelling of the exec transport's `--output-schema`. Omitting it made a structured
  // job behave differently depending on which transport happened to be configured.
  let sawSchema: unknown;
  const schema = { type: "object", properties: { title: { type: "string" } } };
  await runCodexSdkOneShot("x", "/bin/codex", { schema }, {
    createClient: () => ({
      startThread: () => ({
        id: "th_4",
        run: async (_prompt, turnOptions) => {
          sawSchema = turnOptions?.outputSchema;
          return { finalResponse: "{}" };
        },
      }),
    }),
  });
  assert.deepEqual(sawSchema, schema, "a schema run must carry its shape to the provider");
});
