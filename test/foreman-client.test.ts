import { test } from "node:test";
import assert from "node:assert/strict";
import { backlogModel } from "../src/server/foreman/backlog-plan.ts";
import { ForemanClient, describeWrapupWriteFailure } from "../src/server/foreman/client.ts";
import { InjectError } from "../src/server/foreman/queue-apply.ts";
import { LIVE_RUN_DRAINING_CODE } from "../src/shared/daemon-protocol.ts";
import { resolveForemanModel } from "../src/shared/foreman-models.ts";
import { withProcessEnv } from "./helpers/process-env.ts";
import { ensureToken } from "../src/shared/harness-runtime.mjs";

// The worker's config read is the one daemon response it can't afford to take on trust: it
// decides whether Foreman acts and how. These stub `fetch` to stand in for the daemon, since
// the client's only job here is what it does with the bytes that come back.

/** Run `fn` with the daemon serving `body` (and `ok`) for every fetch, then restore. */
async function withDaemon<T>(body: unknown, fn: () => Promise<T>, ok = true): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok,
    status: ok ? 200 : 500,
    json: async () => body,
  })) as unknown as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

const client = new ForemanClient();

test("wrap-up write diagnostics report only HTTP statuses within bounds", async (t) => {
  const sentinel = "private-session-sentinel";
  let status = 0;
  // Fetch's Response constructor excludes some statuses this formatter must classify.
  t.mock.method(globalThis, "fetch", async () => ({ ok: false, status }) as Response);
  for (const [input, expected] of [
    [99, "unknown failure"],
    [100, "HTTP 100"],
    [599, "HTTP 599"],
    [600, "unknown failure"],
  ] as const) {
    status = input;
    await assert.rejects(client.markWrapupAsked(sentinel), (error: unknown) => {
      assert.equal(describeWrapupWriteFailure(error), expected, `status ${input}`);
      return true;
    });
  }
});

test("wrap-up write diagnostics expose only allowlisted transport codes", () => {
  const sentinel = "private-transport-sentinel";
  const reset = Object.assign(new Error(sentinel), { code: "ECONNRESET" });
  assert.equal(describeWrapupWriteFailure(reset), "transport ECONNRESET");
  const socket = Object.assign(new Error(sentinel), { code: "UND_ERR_SOCKET" });
  assert.equal(
    describeWrapupWriteFailure(new TypeError(sentinel, { cause: socket })),
    "transport UND_ERR_SOCKET",
  );
  const unknown = Object.assign(new Error(sentinel), { code: `PRIVATE_${sentinel}` });
  assert.equal(describeWrapupWriteFailure(unknown), "unknown failure");
  assert.equal(describeWrapupWriteFailure(new TypeError(sentinel, { cause: unknown })), "unknown failure");
});

test("inject preserves drain only when the HTTP refusal confirms nothing landed", async (t) => {
  let pasted = false;
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: LIVE_RUN_DRAINING_CODE, pasted }, { status: 409 }));
  await assert.rejects(client.inject("session", "queued work"), (error: unknown) =>
    error instanceof InjectError && !error.mayHaveLanded && error.code === LIVE_RUN_DRAINING_CODE);
  pasted = true;
  await assert.rejects(client.inject("session", "queued work"), (error: unknown) =>
    error instanceof InjectError && error.mayHaveLanded && error.code === undefined);
});

test("resolveReview carries the machine token, and the worker's other requests do not", async (t) => {
  // The resolve route records `foreman` only with the token (docs/plans/remote-control-sdk-sessions
  // 8.3). On any other request it would make Foreman an agent caller and fail `isForemanCaller`.
  const token = ensureToken();
  const seen: Array<{ path: string; headers: Record<string, string> }> = [];
  t.mock.method(globalThis, "fetch", async (...[input, init]: Parameters<typeof fetch>) => {
    seen.push({ path: new URL(String(input)).pathname, headers: (init?.headers ?? {}) as Record<string, string> });
    return Response.json({ ok: true, pasted: true });
  });
  await client.resolveReview("r 1", "answer", "biome");
  await client.inject("session", "queued work");
  const [resolve, inject] = seen;
  assert.equal(resolve!.path, "/api/reviews/r%201/resolve");
  assert.equal(resolve!.headers["x-harness-token"], token);
  assert.equal(resolve!.headers["x-mission-operation-actor"], "foreman");
  assert.equal(Object.hasOwn(inject!.headers, "x-harness-token"), false);
  assert.equal(inject!.headers["x-mission-operation-actor"], "foreman");
});

test("Foreman resolves deep and balanced roles from the daemon's Codex catalog", async () => {
  const liveIds = ["gpt-6.1-sol", "gpt-6.10-sol"];
  const status = { runner: { id: "codex" } };
  const cases = [
    { body: { ...status, codexModelIds: liveIds }, ids: liveIds, model: "gpt-6.10-sol" },
    { body: status, ids: undefined, model: "gpt-6.2-sol" },
    { body: { ...status, codexModelIds: [...liveIds, "--invalid"] }, ids: undefined, model: "gpt-6.2-sol" },
  ];
  await withProcessEnv({ FOREMAN_BACKLOG_MODEL: undefined }, async () => {
    for (const { body, ids, model } of cases) {
      const selection = await withDaemon(body, () => client.llmSelection());
      assert.equal(selection.runner, "codex");
      assert.deepEqual(selection.codexModelIds, ids);
      assert.equal(Object.hasOwn(selection, "codexModelIds"), ids !== undefined);
      for (const role of ["review", "verify"] as const) {
        const resolved = resolveForemanModel(role, {}, {}, selection.runner, selection.codexModelIds);
        assert.equal(resolved.id, model);
        assert.equal(resolved.source, "default");
      }
      assert.equal(backlogModel({}, selection.runner, selection.codexModelIds), model);
    }
  });
});

test("Foreman llmSelection carries discovered per-provider catalogs for Triage and other roles", async () => {
  const { ForemanConfigSchema } = await import("../src/shared/protocol.ts");
  const { triageModel } = await import("../src/server/foreman/triage.ts");
  const status = {
    runner: { id: "claude" },
    codexModelIds: ["gpt-6-luna", "gpt-6.2-luna"],
    providerModelIds: {
      claude: ["claude-haiku-5-5", "claude-haiku-5-6"],
      codex: ["gpt-6-luna", "gpt-6.2-luna"],
      gemini: ["gemini-4-hydrogen", "gemini-4.5-hydrogen"],
    },
  };
  await withProcessEnv({ FOREMAN_TRIAGE_MODEL: undefined }, async () => {
    const selection = await withDaemon(status, () => client.llmSelection());
    assert.deepEqual(selection.providerModelIds, status.providerModelIds);
    assert.equal(triageModel(ForemanConfigSchema.parse({}), "claude", selection.providerModelIds), "claude-haiku-5-6");
    assert.equal(triageModel(ForemanConfigSchema.parse({}), "codex", selection.providerModelIds), "gpt-6.2-luna");
    assert.equal(
      triageModel(ForemanConfigSchema.parse({ triageModel: "claude-sonnet-5" }), "claude", selection.providerModelIds),
      "claude-sonnet-5",
    );
  });
});

test("workflow evidence distinguishes explicit ineligibility from missing or unreadable authority", async () => {
  const tray = { generation: 0, images: [], artifacts: [] };
  for (const registrationEligible of [false, true]) {
    const result = await withDaemon({ ...tray, registrationEligible }, () => client.workflowEvidence("session"));
    assert.equal(result?.registrationEligible, registrationEligible);
  }
  for (const body of [null, tray, { ...tray, registrationEligible: "false" }]) {
    await assert.rejects(withDaemon(body, () => client.workflowEvidence("session")), /eligibility unavailable/);
  }
  await assert.rejects(withDaemon(tray, () => client.workflowEvidence("session"), false), /500/);
});

test("getConfig applies the schema's defaults to a key an older daemon doesn't serve", async () => {
  // The worker is started separately from the daemon (`npm run foreman`), so a new worker
  // against a pre-triage daemon is an ordinary upgrade-window state. Parsing at the edge is
  // what turns that into the documented `on` default rather than an absent value that the
  // tier dispatch has to guess about.
  //
  // Asserted against the enum member and not against `ForemanConfigSchema.parse({}).triage`,
  // which would restate the schema to itself and keep passing through any future flip. This
  // is the layer that decides what a real worker runs on an upgrade, so it names the posture.
  const cfg = await withDaemon(
    { enabled: true, mode: "live", repoAllowlist: ["/repo"], autoApproveAccess: true },
    () => client.getConfig(),
  );
  assert.equal(cfg.triage, "on");
  assert.equal(cfg.mode, "live");
  assert.equal(cfg.enabled, true);
});

test("getConfig rejects a triage value outside the enum instead of passing it through", async () => {
  // A value nobody can vouch for must not reach the tier dispatch. Throwing puts this on the
  // same footing as an unreachable daemon, which the worker already logs and retries - so
  // Foreman idles rather than running under a config it can't read.
  await assert.rejects(
    withDaemon({ enabled: true, mode: "live", triage: "sometimes" }, () => client.getConfig()),
  );
});

test("getConfig passes a valid config through unchanged", async () => {
  const cfg = await withDaemon(
    { enabled: true, mode: "live", repoAllowlist: ["/repo"], autoApproveAccess: false, triage: "on" },
    () => client.getConfig(),
  );
  assert.equal(cfg.triage, "on");
  assert.equal(cfg.autoApproveAccess, false);
  assert.deepEqual(cfg.repoAllowlist, ["/repo"]);
});

test("getConfig throws on a non-2xx, like every other read", async () => {
  await assert.rejects(withDaemon({}, () => client.getConfig(), false), /\/api\/foreman\/config -> 500/);
});

test("instructions projects only exact text from the expanded document view", async () => {
  const exact = " \r\n# Operator\r\n\r\nCafé 😀\t \n";
  const text = await withDaemon(
    {
      text: exact,
      defaultText: "# Built in\n",
      source: "custom",
      etag: "foreman-instructions-v1:abc",
    },
    () => client.instructions(),
  );
  assert.equal(text, exact);
});

test("instructions keeps malformed and unavailable responses on the safe fallback path", async () => {
  assert.equal(await withDaemon({ source: "builtin" }, () => client.instructions()), "");
  await assert.rejects(
    withDaemon({}, () => client.instructions(), false),
    /\/api\/foreman\/instructions -> 500/,
  );
});

test("workflow ownership reads the session-filtered run page", async () => {
  const real = globalThis.fetch;
  let requested = "";
  globalThis.fetch = (async (input: string | URL | Request) => {
    requested = String(input);
    return {
      ok: true,
      status: 200,
      json: async () => ({ items: [{ id: "run-1", status: "running" }], nextCursor: null }),
    } as Response;
  }) as typeof fetch;
  try {
    const runs = await client.workflowRuns("claude:session/1");
    assert.equal(runs[0]?.id, "run-1");
  } finally {
    globalThis.fetch = real;
  }
  assert.match(requested, /\/api\/workflow-runs\?session=claude%3Asession%2F1&limit=200$/);
});

test("submitted Foreman replies use settled prompt injection; unsubmitted drafts do not", async () => {
  const real = globalThis.fetch;
  const calls: Array<{ url: string; body: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response;
  }) as typeof fetch;
  try {
    await client.sendText("session/1", "Fix both findings.", true);
    await client.sendText("session/1", "Draft only.", false);
  } finally {
    globalThis.fetch = real;
  }

  assert.match(calls[0]!.url, /\/api\/sessions\/session%2F1\/inject$/);
  assert.deepEqual(calls[0]!.body, { text: "Fix both findings.", origin: "foreman" });
  assert.match(calls[1]!.url, /\/api\/sessions\/session%2F1\/send$/);
  // BOTH halves declare `origin: "foreman"`, and that is the load-bearing part of this
  // assertion rather than incidental body shape. The two routes are one delivery split by
  // whether an Enter is spent, so a draft that under-declared itself would route Foreman's
  // own text around the daemon's invite backstop - reaching the composer of a session that
  // never invited Foreman, which is the intrusion arriving one keystroke short.
  assert.deepEqual(calls[1]!.body, { text: "Draft only.", submit: false, origin: "foreman" });
});

test("Foreman backlog actions never override a disabled task", async () => {
  const real = globalThis.fetch;
  const calls: Array<{ url: string; body: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response;
  }) as typeof fetch;
  try {
    await client.dispatchTask("task/1", "model-a");
    await client.assignTask("task/1", "session/1");
  } finally {
    globalThis.fetch = real;
  }

  assert.deepEqual(calls[0]!.body, { defaultModel: "model-a" });
  assert.deepEqual(calls[1]!.body, {
    sessionId: "session/1",
    confirmReset: true,
  });
});

// ---- transcript: the other read whose bytes carry a safety property ----

test("transcript coerces an old daemon's string tools back into named calls", async () => {
  // `tools` was `string[]` before it carried inputs, and the worker is started separately from
  // the daemon - so this skew is an ordinary upgrade-window state, not a corrupt response. Left
  // as cast, those strings reach the denylist as `t.input ? … : t.name` with BOTH undefined, so
  // every call flattens to the literal "undefined": the tool names and the commands drop out of
  // the scan while prose still matches, and a `Bash(rm -rf …)` reads as clean. Coercing to
  // `{ name }` restores exactly what that daemon could ever say - the name - and nothing more.
  const w = await withDaemon(
    { messages: [{ id: "m1", role: "assistant", text: "cleaning up", tools: ["Bash", "Read"], ts: 1 }], truncated: false },
    () => client.transcript("s1"),
  );
  assert.deepEqual(w.messages[0]!.tools, [{ name: "Bash" }, { name: "Read" }]);
  assert.equal(w.messages[0]!.text, "cleaning up", "the rest of the turn is untouched");
});

test("transcript passes a current daemon's tool calls through with their inputs", async () => {
  const w = await withDaemon(
    {
      messages: [{ id: "m1", role: "assistant", text: "", tools: [{ name: "Bash", input: '{"command":"rm -rf /tmp/x"}' }], ts: 1 }],
      truncated: true,
      headCount: 0,
    },
    () => client.transcript("s1"),
  );
  assert.deepEqual(w.messages[0]!.tools, [{ name: "Bash", input: '{"command":"rm -rf /tmp/x"}' }]);
  assert.equal(w.truncated, true, "the window's own fields survive the normalization");
  assert.equal(w.headCount, 0);
});

test("transcript drops a tool entry it cannot read rather than carrying a half-formed call", async () => {
  // A nameless entry would scan as "undefined" just as a bare string does; an absent `tools`
  // would throw in `riskContextFrom`. Neither may become the permissive answer.
  const w = await withDaemon(
    {
      messages: [
        { id: "m1", role: "assistant", text: "a", tools: [{ input: '{"command":"ls"}' }, null, 7], ts: 1 },
        { id: "m2", role: "assistant", text: "b", ts: 2 },
      ],
      truncated: false,
    },
    () => client.transcript("s1"),
  );
  assert.deepEqual(w.messages[0]!.tools, []);
  assert.deepEqual(w.messages[1]!.tools, []);
});

test("transcript survives a response carrying no window at all", async () => {
  const w = await withDaemon({ unavailable: true, truncated: false }, () => client.transcript("s1"));
  assert.deepEqual(w.messages, []);
  assert.equal(w.unavailable, true);
});

test("Foreman requests registered evidence rather than the dashboard staging tray", async () => {
  const real = globalThis.fetch;
  let requested = "";
  globalThis.fetch = (async (url) => {
    requested = String(url);
    return new Response(JSON.stringify({ generation: 1, images: [], artifacts: [], registrationEligible: true }));
  }) as typeof fetch;
  try {
    await client.workflowEvidence("session");
    assert.equal(new URL(requested).searchParams.get("view"), "registered");
  } finally {
    globalThis.fetch = real;
  }
});
