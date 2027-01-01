#!/usr/bin/env node
import { UPDATE_HELPER_FILES } from "./update-helper-files.mjs";
import { findDisallowedModCalls } from "./mod-calls.mjs";
// Boot the built bundles and prove they actually RUN.
//
// What is at stake: `npm run build` succeeding while the artifact it produced cannot start.
// That is not hypothetical - it shipped. `src/shared/claude-settings.ts` pulls in
// `jsonc-parser`, which has no `exports` map and whose `main` is a UMD build; esbuild's
// default `main-fields` for `platform=node` is `main,module`, so the ESM daemon bundle got
// the UMD copy, whose internal `require("./impl/format")` cannot be resolved statically.
// esbuild emitted a `__require` shim that throws on the first call, and the bundle died on
// its very first line of work:
//
//   Error: Dynamic require of "./impl/format" is not supported
//
// Every gate passed. Typecheck reads source, not the bundle. The unit tests import from
// `src/`. And the build step only asserts that esbuild EMITTED something. The Electron shell
// is the only thing that runs `dist/server/index.mjs`, so the failure surfaced as a packaged
// app that crash-looped - 18,052 stack traces in one operator's daemon.log - while CI stayed
// green. Nothing about the defect was subtle; nothing was looking.
//
// So this is the missing assertion, and it is deliberately the dumbest one that could work:
// start the thing, wait for it to answer, stop it. It does not test behaviour - the unit
// tests do that far better against source. It tests that the bytes we ship are loadable,
// which is the one question a bundler can get wrong and a source-level suite can never ask.
//
// Kept as a script rather than a `node:test` file on purpose: every test in `test/` runs
// against `src/` and passes on a fresh checkout, and one that silently depended on `dist/`
// would fail for anyone who had not built first - reporting a missing build as a broken
// daemon. This runs after `npm run build`, where the artifact is guaranteed to exist.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, copyFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Long enough for a cold ESM load of a ~780KB bundle on a slow CI runner. */
const BOOT_TIMEOUT_MS = 30_000;
const POLL_MS = 200;

/** How long the daemon's watchdog worker gets to load and run its first poll. */
const WATCHDOG_READY_MS = 15_000;

/** Same budget, for the MCP bundle's cold load plus two round-trips. */
const MCP_HANDSHAKE_MS = 30_000;

/**
 * A port unlikely to collide with a developer's running daemon (7317) or anything else on
 * the box. The smoke never talks to a real daemon and must never be mistaken for one.
 */
const PORT = 7519;

function fail(msg) {
  console.error(`[smoke] FAIL: ${msg}`);
  process.exitCode = 1;
}

/** How long a bundle gets to honour SIGTERM before it is killed outright. */
const KILL_GRACE_MS = 2_000;

/**
 * End a spawned bundle for good, and do not return until it is actually gone.
 *
 * `SIGTERM` is a request, and the bundles this script exists to catch are the ones least likely
 * to honour it. A smoke that sends one and moves on leaves the child alive with its stdio pipes
 * attached to us, which keeps the event loop open and means `npm run smoke` never exits. A hung
 * build is not a red build: it burns the job's whole timeout and reports nothing useful.
 *
 * AWAITED, and deliberately NOT `unref`'d - which is where this differs from its counterpart in
 * `src/server/mission-mcp.ts`, and why the two cannot share one implementation. The daemon is a
 * long-lived process that must never be held open by a dying probe, so unref is right there.
 * This is a short-lived CLI with the opposite hazard: on the success path nothing else is
 * referenced by the time this returns, so an unref'd escalation timer lets node exit BEFORE the
 * SIGKILL is ever delivered. The smoke then reports a clean run while leaving the orphan behind
 * - exactly the malformed-bundle case the reaper exists for, silently unhandled. Observed: two
 * such orphans survived a "successful" smoke run against a SIGTERM-trapping bundle.
 *
 * So the child stays referenced and this awaits its `exit` UNCONDITIONALLY. There is no
 * give-up path on purpose: returning early while the process is still alive would be this
 * function reporting a reap it did not perform, which is the same false assurance in a
 * different disguise. `SIGKILL` cannot be trapped, so the only way to outlive it is a state no
 * userland retry could fix anyway - and a build that stops with an obvious hung teardown is
 * more honest than one that prints "ok" over a live orphan.
 */
async function reap(child) {
  for (const stream of [child.stdout, child.stderr, child.stdin]) {
    stream?.removeAllListeners("data");
    // `destroy()` and a racing EPIPE both emit `error`, and an `error` with no listener throws.
    stream?.on("error", () => {});
    stream?.destroy();
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  // Attached BEFORE the signal, so a child that dies instantly cannot settle between the check
  // above and the listener below and leave this waiting on an event that already fired.
  const exited = new Promise((r) => child.once("exit", () => r()));
  child.kill("SIGTERM");
  // An interval rather than one shot: it keeps escalating for as long as the child is there,
  // and being referenced it also keeps this process alive to deliver them.
  const escalate = setInterval(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, KILL_GRACE_MS);
  try {
    await exited;
  } finally {
    clearInterval(escalate);
  }
}

/**
 * Boot the daemon bundle against a throwaway state dir and wait for `/api/health`.
 *
 * `MISSION_HOME` is a fresh temp dir every run, which is not tidiness: the daemon is the
 * only writer of the SQLite DB, and pointing a smoke run at `~/.mission-control` would have
 * it open the operator's live database - the exact accident `openDb`'s test-runner guard
 * exists to prevent, on a path that guard does not cover.
 */
async function smokeDaemon() {
  const home = await mkdtemp(join(tmpdir(), "mc-smoke-"));
  const child = spawn(process.execPath, ["dist/server/index.mjs"], {
    env: { ...process.env, MISSION_HOME: home, MISSION_PORT: String(PORT),
      // Explicit, so an operator's MISSION_LOOP_STALL_MS=0 cannot turn the watchdog probe below off.
      MISSION_LOOP_STALL_MS: "5000",
      // Copilot is on by default and its supervisor launches it at daemon start. This boot runs on
      // the machine's real PATH and sign-ins, so without this a smoke run would start a real Copilot
      // and spend tokens. The fresh state dir takes the seed (docs/configuration.md).
      MISSION_FEATURE_FLAGS_SEED: JSON.stringify({ overrides: { copilot: false } }) },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));

  let exited = null;
  child.on("exit", (code, signal) => (exited = { code, signal }));

  try {
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    for (;;) {
      // A crash is reported the moment it happens rather than after the full timeout: the
      // whole failure mode here is a bundle that dies instantly, and making the operator
      // wait 30s to be told so buries the stack trace we actually want them to read.
      if (exited) {
        fail(`the daemon bundle exited (code ${exited.code}, signal ${exited.signal}) instead of listening`);
        console.error(output.trimEnd());
        return;
      }
      if (Date.now() > deadline) {
        fail(`the daemon bundle did not answer /api/health within ${BOOT_TIMEOUT_MS}ms`);
        console.error(output.trimEnd());
        return;
      }
      const res = await fetch(`http://127.0.0.1:${PORT}/api/health`).catch(() => null);
      if (res?.ok) {
        const body = await res.json().catch(() => ({}));
        if (body.service !== "mission-control") {
          fail(`/api/health answered, but as ${JSON.stringify(body.service)}`);
          return;
        }
        console.log(`[smoke] daemon bundle boots and serves /api/health (version ${body.version})`);
        // The watchdog's worker is a separate bundle the daemon loads at runtime, and a missing
        // one only costs the stack capture, so the daemon keeps serving. Wait for the worker to
        // say it is polling; a failure line, or no word before the deadline, fails the smoke.
        const readyBy = Date.now() + WATCHDOG_READY_MS;
        while (!/\[watchdog\] capture worker ready /.test(output)) {
          if (/\[watchdog\] capture worker (failed|exited|did not start)/.test(output) || Date.now() > readyBy || exited) {
            fail(`the event-loop watchdog's capture worker did not report ready within ${WATCHDOG_READY_MS}ms`);
            console.error(output.trimEnd());
            return;
          }
          await new Promise((r) => setTimeout(r, POLL_MS));
        }
        console.log("[smoke] event-loop watchdog worker loads from the build");
        // Same for the WAL checkpoint worker: a missing bundle only moves checkpoints back onto
        // the event loop, so the daemon keeps serving and only this line can notice.
        while (!/\[sqlite\] checkpoint worker ready/.test(output)) {
          if (/\[sqlite\] checkpoint worker failed/.test(output) || Date.now() > readyBy || exited) {
            fail("the daemon's WAL checkpoint worker did not report ready from the build");
            console.error(output.trimEnd());
            return;
          }
          await new Promise((r) => setTimeout(r, POLL_MS));
        }
        console.log("[smoke] WAL checkpoint worker loads from the build");
        // The workflow worker is lazy. Health alone cannot expose a missing bundle.
        const page = await fetch(`http://127.0.0.1:${PORT}/api/workflow-runs?limit=1`, {
          signal: AbortSignal.timeout(BOOT_TIMEOUT_MS),
        }).catch(() => null);
        if (!page?.ok || !Array.isArray((await page.json().catch(() => ({}))).items)) {
          fail("the bundled workflow reader did not return a run page");
          console.error(output.trimEnd());
          return;
        }
        console.log("[smoke] read-only workflow worker serves a run page from the build");
        // The files every plugin's page loads are a build of their own, read from beside the daemon.
        await fetch(`http://127.0.0.1:${PORT}/api/feature-flags`, {
          method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "flag", id: "plugins", enabled: true }),
          signal: AbortSignal.timeout(BOOT_TIMEOUT_MS),
        }).catch(() => null);
        for (const [file, holds] of [["mission-control.js", "missionControl"], ["mission-control.css", "--mc-background"]]) {
          const served = await fetch(`http://127.0.0.1:${PORT}/api/plugins/sdk/v1/${file}`, {
            signal: AbortSignal.timeout(BOOT_TIMEOUT_MS),
          }).catch(() => null);
          if (!served?.ok || !(await served.text().catch(() => "")).includes(holds)) {
            fail(`the plugin helper file ${file} was not served from the build: ${served?.status ?? "no answer"}`);
            console.error(output.trimEnd());
            return;
          }
        }
        console.log("[smoke] plugin helper script and stylesheet are served from the build");
        // The cost dashboard's reader is lazy too, behind a preview flag that a seed cannot switch on.
        await fetch(`http://127.0.0.1:${PORT}/api/feature-flags`, {
          method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "flag", id: "cost-dashboard", enabled: true }),
          signal: AbortSignal.timeout(BOOT_TIMEOUT_MS),
        }).catch(() => null);
        const cost = await fetch(`http://127.0.0.1:${PORT}/api/cost/overview`, {
          signal: AbortSignal.timeout(BOOT_TIMEOUT_MS),
        }).catch(() => null);
        const costBody = await cost?.text().catch(() => null);
        if (!cost?.ok || !costBody?.includes('"perPr"')) {
          fail(`the built cost reader did not serve the dashboard overview: ${cost?.status ?? "no answer"} ${costBody ?? ""}`);
          console.error(output.trimEnd());
          return;
        }
        console.log(`[smoke] cost reader answers GET /api/cost/overview from the build: ${cost.status} ${costBody}`);
        await smokeForeman(home);
        return;
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } finally {
    await reap(child);
    await rm(home, { recursive: true, force: true });
  }
}

/**
 * Boot the exact Foreman artifact the packaged Electron app supervises and prove it acquires
 * the daemon lease. A source-level worker test cannot catch a missing build entry or a main
 * process pointing at an artifact the package never produced.
 *
 * The smoke database is empty and backlog autopilot is off, so this starts no agent and spends
 * no model tokens. It only exercises the worker's load, HTTP, and lease boundaries.
 */
async function smokeForeman(home) {
  const child = spawn(process.execPath, ["dist/server/foreman-worker.mjs"], {
    env: { ...process.env, MISSION_HOME: home, MISSION_PORT: String(PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));
  let exited = null;
  child.on("exit", (code, signal) => (exited = { code, signal }));

  try {
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    for (;;) {
      if (exited) {
        fail(
          `the Foreman bundle exited (code ${exited.code}, signal ${exited.signal}) ` +
            "instead of acquiring its lease",
        );
        console.error(output.trimEnd());
        return;
      }
      if (Date.now() > deadline) {
        fail(`the Foreman bundle did not acquire its lease within ${BOOT_TIMEOUT_MS}ms`);
        console.error(output.trimEnd());
        return;
      }
      const res = await fetch(`http://127.0.0.1:${PORT}/api/foreman/status`).catch(() => null);
      if (res?.ok) {
        const body = await res.json().catch(() => ({}));
        if (body.running === true) {
          console.log("[smoke] Foreman bundle boots and acquires the daemon lease");
          return;
        }
      }
      await new Promise((resolvePoll) => setTimeout(resolvePoll, POLL_MS));
    }
  } finally {
    await reap(child);
  }
}

/**
 * Loading the Darwin addon must be side-effect free. Requiring it and checking its
 * surface proves the artifact path and Node-API ABI without calling `create`, so smoke
 * never changes the host's power state.
 */
async function smokeNativeKeepAwake() {
  if (process.platform !== "darwin") {
    console.log(`[smoke] native Keep Awake addon deliberately skipped on ${process.platform}`);
    return;
  }
  const addonPath = resolve("dist/native/keep-awake.node");
  if (!existsSync(addonPath)) {
    fail(`the Darwin build is missing ${addonPath}`);
    return;
  }
  let binding;
  try {
    binding = createRequire(import.meta.url)(addonPath);
  } catch (err) {
    fail(`the native Keep Awake addon could not load (${err instanceof Error ? err.message : err})`);
    return;
  }
  if (typeof binding?.create !== "function" || typeof binding?.release !== "function") {
    fail("the native Keep Awake addon does not export create and release functions");
    return;
  }
  console.log("[smoke] native Keep Awake addon loads without creating an assertion");
}

/**
 * The shaper sign-in Keychain addon, checked the same way: load it and check its four
 * functions, without one Keychain call, so smoke never reads or writes an item.
 */
async function smokeNativeKeychain() {
  if (process.platform !== "darwin") {
    console.log(`[smoke] native Keychain addon deliberately skipped on ${process.platform}`);
    return;
  }
  const addonPath = resolve("dist/native/keychain.node");
  if (!existsSync(addonPath)) {
    fail(`the Darwin build is missing ${addonPath}`);
    return;
  }
  let binding;
  try {
    binding = createRequire(import.meta.url)(addonPath);
  } catch (err) {
    fail(`the native Keychain addon could not load (${err instanceof Error ? err.message : err})`);
    return;
  }
  if (["get", "set", "remove", "accounts"].some((name) => typeof binding?.[name] !== "function")) {
    fail("the native Keychain addon does not export get, set, remove and accounts functions");
    return;
  }
  console.log("[smoke] native Keychain addon loads without a Keychain call");
}

/**
 * Pin the packaged main process to the Foreman artifact. Booting the worker proves the bundle;
 * this check proves Electron actually names it, which is the seam that left the installed app
 * healthy while its scheduler never existed.
 */
async function smokeDesktopBackgroundPaths() {
  const mainPath = resolve("dist/main/index.cjs");
  const foremanPath = resolve("dist/server/foreman-worker.mjs");
  if (!existsSync(mainPath) || !existsSync(foremanPath)) {
    fail("the desktop build is missing its main process or Foreman worker bundle");
    return;
  }
  const main = await readFile(mainPath, "utf8");
  if (!main.includes("foreman-worker.mjs") || !main.includes("mission-control-foreman")) {
    fail("the Electron main bundle does not supervise the built Foreman worker");
    return;
  }
  console.log("[smoke] Electron main bundle supervises the built Foreman worker");
}

/**
 * Run the update helper's database step as it ships. The helper runs it before it installs this
 * build, so a bundle that cannot load would roll back every update while the daemon looked healthy.
 */
async function smokeDatabasePreparation() {
  const home = await mkdtemp(join(tmpdir(), "mc-smoke-"));
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const path = join(home, "harness.db");
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE kept (value TEXT); PRAGMA user_version = 187;");
    old.close();
    for (const mode of ["--check", "--prepare"]) {
      const run = spawnSync(process.execPath, ["dist/server/prepare-database.mjs", mode], {
        encoding: "utf8", timeout: BOOT_TIMEOUT_MS, env: { ...process.env, MISSION_HOME: home },
      });
      if (!run.stdout?.includes('"result":"ready"')) {
        fail(`the database preparation bundle did not answer ${mode} (status ${run.status}):\n${run.stdout}${run.stderr}`);
        return;
      }
    }
    if (!existsSync(join(home, "database-prepared.json"))) {
      fail("the database preparation bundle reported ready without recording a backup");
      return;
    }
    const after = new DatabaseSync(path, { readOnly: true });
    const version = after.prepare("PRAGMA user_version").get().user_version;
    after.close();
    if (version !== 187) fail(`the database preparation bundle migrated the database to ${version}`);
    else console.log("[smoke] database preparation bundle backs up without migrating");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/**
 * Speak MCP to the bundle and prove it publishes exactly the tools this build declares.
 *
 * This used to spawn the bundle, wait 3s, and pass if it had not exited. That is a liveness
 * check, and liveness was never the failing property. What actually shipped: `dist/mcp/server.mjs`
 * built six days before `submit_scout_artifacts` landed in source, serving its other seven tools
 * perfectly - loading, running, answering, and missing the one tool a scout is REQUIRED to call
 * to finish its task. A scout landing on it is told to call a tool it was never given, and its
 * task deadlocks with no error and no warning anywhere. The old check passed that bundle, because
 * the bundle was alive. It was just wrong.
 *
 * So it now completes a real `initialize` + `tools/list` and compares the published names against
 * `MISSION_MCP_TOOLS` - the same list every launch pre-approves from. Both directions are failures
 * and they are different bugs: a tool the list declares and the server does not publish is the
 * stale-bundle deadlock above, and a tool the server publishes that the list omits is a tool no
 * launch can ever pre-approve, so calling it stops the agent on a permission prompt.
 *
 * The list is read out of SOURCE while the tools are read out of the BUNDLE, and that is the
 * point - it is the one comparison neither the unit suite (which reads only source, and says so
 * in `mission-mcp.test.ts`) nor a bundler can make.
 *
 * Note what this does NOT protect. It runs after `npm run build`, where a stale bundle is
 * impossible by construction, so it guards the artifact we ship rather than the operator's
 * `dist/`. The daemon's own startup check and the dispatch guard in `mission-mcp.ts` cover that.
 */
async function smokeMcp() {
  // Asked as the daemon's own probe asks (`MISSION_MCP_PROBE_ENV` in
  // `src/shared/mission-mcp-calls.ts`): what the bundle can publish at all, Copilot's
  // restricted-only tools included, which an ordinary session's server never lists.
  const child = spawn(process.execPath, ["dist/mcp/server.mjs"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, MISSION_MCP_PROBE: "1" },
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));

  const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  const result = await new Promise((resolve) => {
    let pending = "";
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(
      () => done({ error: `it did not answer initialize + tools/list within ${MCP_HANDSHAKE_MS}ms` }),
      MCP_HANDSHAKE_MS,
    );
    child.on("error", (err) => done({ error: `it could not be started (${err.message})` }));
    // EPIPE on a stream with no `error` listener is an uncaught exception, and a bundle that
    // dies on load closes stdin under our first write. That must be reported as a failed
    // handshake, not as a crashed smoke run.
    child.stdin.on("error", (err) => done({ error: `its stdin closed (${err.message})` }));
    child.on("exit", (code, signal) => {
      done({ error: `it exited (code ${code}, signal ${signal}) during the handshake` });
    });
    child.stdout.on("data", (d) => {
      pending += d;
      for (;;) {
        const nl = pending.indexOf("\n");
        if (nl === -1) break;
        const line = pending.slice(0, nl).trim();
        pending = pending.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // Tolerate a banner on stdout.
        }
        if (msg.id === 1) {
          if (msg.error) return done({ error: `it refused initialize (${msg.error.message})` });
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (msg.id === 2) {
          if (msg.error) return done({ error: `it refused tools/list (${msg.error.message})` });
          const tools = msg.result?.tools;
          if (!Array.isArray(tools)) return done({ error: "its tools/list answer carried no tool array" });
          done({ tools });
        }
      }
    });
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mission-control-smoke", version: "1" },
      },
    });
  });

  // Awaited before anything is reported, so the child is confirmed gone on every path -
  // including the successful one, where nothing else would keep this process alive.
  await reap(child);

  if (result.error) {
    fail(`the MCP bundle did not complete an MCP handshake: ${result.error}`);
    if (stderr.trim()) console.error(stderr.trimEnd());
    return;
  }

  const declared = await declaredMcpTools();
  if (!declared) return;
  const published = new Set(
    result.tools.map((tool) => tool.name).filter((name) => typeof name === "string"),
  );
  const missing = declared.filter((t) => !published.has(t));
  const extra = [...published].filter((t) => !declared.includes(t));
  if (missing.length) {
    fail(
      `MISSION_MCP_TOOLS declares ${missing.join(", ")}, which the MCP bundle does not publish - ` +
        `a launch pre-approves the name and the agent then finds no such tool, which is a task ` +
        `that deadlocks rather than one that fails`,
    );
  }
  if (extra.length) {
    fail(
      `the MCP bundle publishes ${extra.join(", ")}, which MISSION_MCP_TOOLS does not declare - ` +
        `no launch can pre-approve a name that is not on that list, so calling it stops the ` +
        `agent on a permission prompt`,
    );
  }
  if (missing.length || extra.length) return;
  const createTask = result.tools.find((tool) => tool.name === "create_task");
  const properties = createTask?.inputSchema?.properties;
  if (!properties?.repository || !properties?.additionalRepositories) {
    fail(
      "the built create_task schema does not publish repository and additionalRepositories - " +
        "the daemon supports cross-repository tasks but the bundled agent tool cannot request one",
    );
    return;
  }
  const extraRepoLimit = await declaredTaskExtraRepoLimit();
  if (extraRepoLimit === null) return;
  if (properties.additionalRepositories.maxItems !== extraRepoLimit) {
    fail(
      "the built create_task schema does not preserve MAX_TASK_EXTRA_REPOS from the shared contract",
    );
    return;
  }
  console.log(`[smoke] mcp bundle publishes all ${declared.length} declared tools`);
}

async function declaredTaskExtraRepoLimit() {
  // Defined beside the task kinds (and re-exported by protocol.ts) so the resident launch
  // schemas can share it without an import cycle.
  const source = await readFile(resolve("src/shared/task.ts"), "utf8");
  const value = /export const MAX_TASK_EXTRA_REPOS = (\d+);/.exec(source)?.[1];
  if (!value) {
    fail("MAX_TASK_EXTRA_REPOS could not be read out of src/shared/task.ts");
    return null;
  }
  return Number(value);
}

/**
 * The tool names this build DECLARES, read from `mission-mcp.ts` rather than duplicated here.
 *
 * A scrape rather than an import because this script is plain `node` with no TypeScript
 * loader, and the alternative - a hand-copied list in a smoke script - is a fourth place the
 * vocabulary can drift, which is the exact class of bug the check above exists to catch.
 * The constants it has to resolve live in their own single-spelling modules, so they are
 * read from there for the same reason.
 *
 * A name arriving as a constant this script cannot resolve is a FAILURE rather than a skip,
 * which is why adding one to `MISSION_MCP_TOOLS` means adding it to the map below too. Silently
 * dropping it would shrink the declared list and quietly hand the "extra" branch above a tool
 * the bundle publishes and nobody declares - the opposite of what happened.
 */
async function declaredMcpTools() {
  const read = async (path) => await readFile(resolve(path), "utf8");
  const source = await read("src/server/mission-mcp.ts");
  const block = /export const MISSION_MCP_TOOLS = \[([\s\S]*?)\] as const;/.exec(source)?.[1];
  if (!block) {
    fail("MISSION_MCP_TOOLS could not be read out of src/server/mission-mcp.ts - has it been renamed?");
    return null;
  }
  const tools = [];
  for (const line of block.split("\n")) {
    const literal = /^\s*"([a-z_]+)",/.exec(line);
    if (literal) {
      tools.push(literal[1]);
      continue;
    }
    // Some names arrive as imported constants, each spelled in exactly one module: the two
    // submission tools, workflow evidence, the two retro tools, and the two a plan
    // task's prompt names and its launch pre-approves.
    const ref = /^\s*([A-Z_]+),/.exec(line);
    if (!ref) continue;
    const from = {
      SUBMIT_ENSEMBLE_RESULT_TOOL: "src/server/ensembles/submission-tool.ts",
      SUBMIT_SCOUT_ARTIFACTS_TOOL: "src/server/scouts/submission-tool.ts",
      SUBMIT_WORKFLOW_EVIDENCE_TOOL: "src/server/workflows/evidence-tool.ts",
      COMPLETE_RETRO_NO_CHANGE_TOOL: "src/server/retro-tool.ts",
      REPORT_RETRO_OUTCOME_TOOL: "src/server/retro-tool.ts",
      PLAN_DECISIONS_TOOL: "src/server/plans/tools.ts",
      PLAN_SCHEDULING_TOOL: "src/server/plans/tools.ts",
      PLAN_PUBLICATION_TOOL: "src/server/plans/tools.ts",
      PLAN_CONTEXT_TOOL: "src/server/plans/tools.ts",
      PLAN_SAVE_TOOL: "src/server/plans/tools.ts",
      PLAN_READ_TOOL: "src/server/plans/tools.ts",
    }[ref[1]];
    if (!from) {
      fail(`MISSION_MCP_TOOLS names ${ref[1]}, which this smoke does not know how to resolve`);
      return null;
    }
    const value = new RegExp(String.raw`export const ${ref[1]} = "([a-z_]+)"`).exec(await read(from))?.[1];
    if (!value) {
      fail(`${ref[1]} could not be read out of ${from}`);
      return null;
    }
    tools.push(value);
  }
  if (!tools.length) {
    fail("MISSION_MCP_TOOLS scraped empty - has its shape changed?");
    return null;
  }
  return tools;
}

/**
 * Prove the satellite paths the DAEMON BUNDLE computes land on the bundles we just built.
 *
 * The failure this catches has already shipped once, for the Codex hook bridge: the
 * specifier was written from a module four levels down in the source tree, esbuild
 * collapsed everything into `dist/server/index.mjs`, and `import.meta.url` became that one
 * file's - so the path resolved above the repo, `existsSync` failed, and every packaged
 * build silently launched Codex uninstrumented. The designed fallback, firing for a reason
 * that is not the designed one. Nothing was looking: typecheck reads source, the unit tests
 * import from `src/`, and a path that merely does not exist throws nothing.
 *
 * So this reads the specifiers out of the built bundle and resolves them relative to the
 * bundle's own location, which is exactly what the daemon does at runtime. It is the one
 * question a source-level suite cannot ask, and the two answers it checks - the MCP server
 * a dispatched session is pointed at, and the hook bridge a dispatched Codex session runs -
 * are both launch paths whose failure mode is silence.
 */
async function smokeSatellitePaths() {
  const bundle = resolve("dist/server/index.mjs");
  const source = await readFile(bundle, "utf8");
  const expected = [
    ["MCP server", "dist/mcp/server.mjs"],
    ["Codex hook bridge", "dist/satellites/codex-hook.mjs"],
    ["Managed resume guard", "dist/satellites/resume-guard.mjs"],
    ["resident MCP scoped launcher", "dist/satellites/resident-mcp-launcher.mjs"],
    ["Pi extension", "dist/pi-integration/extension.js"],
  ];
  for (const [label, built] of expected) {
    const m = new RegExp(String.raw`new URL\d*\("([^"]*${built.replace(/[./]/g, "\\$&")})", *import\.meta\.url\)`)
      .exec(source);
    if (!m) {
      fail(`the daemon bundle computes no path for the ${label} - has its resolver been renamed?`);
      continue;
    }
    const resolved = fileURLToPath(new URL(m[1], pathToFileURL(bundle)));
    if (resolved !== resolve(built)) {
      fail(`the daemon bundle resolves the ${label} to ${resolved}, but it was built at ${resolve(built)}`);
      continue;
    }
    if (!existsSync(resolved)) {
      fail(`the daemon bundle resolves the ${label} to ${resolved}, which does not exist`);
      continue;
    }
    console.log(`[smoke] daemon bundle resolves the ${label} to the built artifact`);
  }
}

/** The `mod-calls` check (spec 7.10): the mod's source reaches only the daemon paths in `src/mod/allowed-calls.json`. */
function smokeModCalls() {
  const refused = findDisallowedModCalls(resolve("."));
  if (refused.length > 0) {
    fail(`the mod calls daemon paths outside src/mod/allowed-calls.json: ${refused.map((r) => `${r.path} (${r.file})`).join(", ")}`);
    return;
  }
  console.log("[smoke] mod-calls: the mod reaches only /api/health and /dispatch/*");
}

/**
 * Prove `npm run build:mod` left the Claude Code mod and its folder marketplace in the shape
 * `mctl setup` stages and installs (spec 7.10, 7.10a): a plugin manifest carrying the app's
 * version and a `modApi` integer, a hooks file naming a module that exists, the state contract
 * the manifest names, and a marketplace whose relative `source` reaches the plugin. When the
 * `claude` CLI is installed it also runs `claude plugin validate`, which is how a layout the
 * engine would refuse shows up here rather than on a person's machine.
 */
async function smokeModBuild() {
  // The app ships the v2 mod only. The retired v1 mod must be neither built into nor listed by the
  // marketplace, or Claude Code's plugin browser could install it beside v2.
  await smokeModPlugin("mission-controller");
  const modRoot = resolve("dist/mod");
  const market = JSON.parse(await readFile(join(modRoot, ".claude-plugin", "marketplace.json"), "utf8"));
  const names = (market.plugins ?? []).map((p) => p.name);
  if (names.length !== 1 || names[0] !== "mission-controller" || existsSync(join(modRoot, "mission-control"))) {
    fail(`the built marketplace must carry the v2 mod only, but it lists ${JSON.stringify(names)}${existsSync(join(modRoot, "mission-control")) ? " and dist/mod/mission-control exists" : ""}`);
    return;
  }
  console.log("[smoke] the built marketplace carries the v2 mod only");
}

async function smokeModPlugin(name) {
  const modRoot = resolve("dist/mod");
  const pluginDir = join(modRoot, name);
  const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
  try {
    const pkg = await readJson(resolve("package.json"));
    const plugin = await readJson(join(pluginDir, ".claude-plugin", "plugin.json"));
    if (plugin.name !== name) throw new Error(`plugin.json names ${plugin.name}, not ${name}`);
    if (plugin.version !== pkg.version) throw new Error(`plugin.json version ${plugin.version} is not the app's ${pkg.version}`);
    if (!Number.isInteger(plugin.modApi)) throw new Error("plugin.json has no integer modApi");
    if (!existsSync(join(pluginDir, plugin.types))) throw new Error(`plugin.json names types ${plugin.types}, which does not exist`);
    const hooks = await readJson(join(pluginDir, "hooks", "hooks.json"));
    if (!Array.isArray(hooks.modules) || hooks.modules.length !== 1) throw new Error("hooks.json must name exactly one module");
    if (!existsSync(join(pluginDir, "hooks", hooks.modules[0]))) throw new Error(`hooks.json names ${hooks.modules[0]}, which does not exist`);
    const market = await readJson(join(modRoot, ".claude-plugin", "marketplace.json"));
    const entry = market.plugins?.find((p) => p.name === name);
    if (!entry || typeof entry.source !== "string" || !entry.source.startsWith("./")) {
      throw new Error(`marketplace.json must list ${name} with a relative source`);
    }
    if (!existsSync(join(modRoot, entry.source, ".claude-plugin", "plugin.json"))) throw new Error(`marketplace source ${entry.source} does not reach the plugin`);
  } catch (error) {
    fail(`the built mod ${name} is not in the expected shape: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  console.log(`[smoke] the mod ${name} and its folder marketplace are in the expected shape`);
  if (spawnSync("claude", ["--version"], { stdio: "ignore" }).status !== 0) {
    console.log("[smoke] claude is not installed; skipping claude plugin validate");
    return;
  }
  const validated = spawnSync("claude", ["plugin", "validate", pluginDir], { encoding: "utf8" });
  if (validated.status !== 0) fail(`claude plugin validate rejected the built mod ${name}:\n${validated.stdout}${validated.stderr}`);
  else console.log(`[smoke] claude plugin validate accepts the built mod ${name}`);
}

/**
 * Copilot's docs index (`dist/copilot/docs-index.json`): the packaged app has no `docs/`, so the
 * lookup tools answer only from this file. A build that skipped it ships a Copilot that can search
 * nothing.
 */
async function smokeCopilotDocsIndex() {
  const path = resolve("dist/copilot/docs-index.json");
  if (!existsSync(path)) {
    fail(`the build is missing ${path}; run npm run build:copilot-knowledge`);
    return;
  }
  const index = JSON.parse(await readFile(path, "utf8"));
  const keys = new Set((index.sections ?? []).map((section) => section.key));
  if (index.version !== 1 || !keys.has("docs/copilot.md#copilot") || !keys.has("docs/voice.md#turning-voice-on")) {
    fail("the Copilot docs index is not a version 1 index of this checkout's docs");
    return;
  }
  console.log(`[smoke] Copilot docs index carries ${keys.size} doc sections`);
}

/**
 * Prove the second Vite entry is a real isolated document and Mermaid remains outside
 * the dashboard's initial static import graph. A missing file would otherwise be answered
 * by the daemon's SPA fallback, which looks like a successful HTTP load until the bridge
 * times out in front of a checkout file.
 */
async function smokeMermaidRenderer() {
  const webRoot = resolve("dist/web");
  const rendererHtmlPath = join(webRoot, "mermaid-renderer.html");
  const rendererScriptPath = join(webRoot, "assets", "mermaid-renderer.js");
  const indexHtmlPath = join(webRoot, "index.html");
  const manifestPath = join(webRoot, ".vite", "manifest.json");
  for (const path of [rendererHtmlPath, rendererScriptPath, indexHtmlPath, manifestPath]) {
    if (!existsSync(path)) {
      fail(`the web build is missing ${path}`);
      return;
    }
  }
  const [rendererHtml, rendererScript, indexHtml, manifestSource] = await Promise.all([
    readFile(rendererHtmlPath, "utf8"),
    readFile(rendererScriptPath, "utf8"),
    readFile(indexHtmlPath, "utf8"),
    readFile(manifestPath, "utf8"),
  ]);
  if (rendererHtml === indexHtml || !rendererHtml.includes("Content-Security-Policy")) {
    fail("mermaid-renderer.html is the SPA fallback or has lost its Content Security Policy");
    return;
  }
  const manifest = JSON.parse(manifestSource);
  const app = manifest["index.html"];
  if (!app?.isEntry || !existsSync(join(webRoot, app.file))) {
    fail("the Vite manifest does not publish the dashboard entry");
    return;
  }
  if (
    !rendererHtml.includes("nonce=\"mission-mermaid-v1\"") ||
    !rendererHtml.includes("src=\"/assets/mermaid-renderer.js\"") ||
    !rendererScript.includes('globalThis["mermaid"]') ||
    !rendererScript.includes("mission:mermaid-ready")
  ) {
    fail("the isolated Mermaid renderer is missing its nonce-authorized classic bundle");
    return;
  }
  if (indexHtml.includes("mermaid-renderer")) {
    fail("the dashboard's initial document now includes the Mermaid renderer bundle");
    return;
  }
  console.log("[smoke] isolated Mermaid renderer exists and stays outside the dashboard entry");
}

async function smokePiExtension() {
  const extension = await import(pathToFileURL(resolve("dist/pi-integration/extension.js")).href);
  if (!/^[a-f0-9]{64}$/.test(extension.missionControlBuild?.version) ||
      !existsSync(extension.missionControlBuild?.mcpServerPath)) {
    fail("Pi extension build marker or baked MCP path is invalid");
    return;
  }
  const handlers = new Map();
  let tools = 0;
  extension.default({ on: (name, fn) => handlers.set(name, fn), registerTool: () => tools++ });
  if (tools !== 0 || !handlers.has("agent_settled") || handlers.has("agent_end")) {
    fail("Pi extension factory or settlement boundary is invalid");
    return;
  }
  console.log("[smoke] Pi .js extension loads with build metadata and settled lifecycle");
}

await smokePiExtension();
/**
 * Prove the pinned Pi SDK is INSIDE the daemon bundle, and that it loads.
 *
 * Two questions, and the artifact can only answer one of them by itself.
 *
 * The first is answered by reading `dist/server/index.mjs`: the vendor package must be
 * INLINED rather than left as a runtime specifier, because a packaged app has no
 * `node_modules` for `import("@earendil-works/pi-coding-agent")` to resolve against - and
 * the failure would be a managed Pi dispatch that refuses on a machine where nothing looks
 * wrong. The `createRequire` banner is checked in the same pass: Pi's dependency tree
 * carries CommonJS modules that `require("child_process")`, which esbuild compiles to a
 * `__require` shim that THROWS in an ESM bundle. That is the exact defect this whole script
 * was written for, one package later.
 *
 * The second cannot be asked of that file at all. Its Pi module is an internal lazy chunk
 * with no export anyone outside can reach, and importing the bundle starts a daemon. So the
 * load is proven on a second artifact built from the daemon's OWN entry module for the
 * driver plus a synthetic OAuth probe, with flags READ OUT OF `build:server` - a probe
 * carrying its own copy of the bundler configuration would pass while the shipped one
 * failed, which is the same class of lie as the stale MCP bundle above.
 *
 * It loads the SDK and derives OAuth auth from in-memory synthetic credentials with fetch
 * disabled. It reads no operator credentials, opens no session file, and contacts nothing.
 */
async function smokePiSdkBundle() {
  const bundle = resolve("dist/server/index.mjs");
  const source = await readFile(bundle, "utf8");
  if (!source.startsWith("import{createRequire as __mcCreateRequire}")) {
    fail(
      "the daemon bundle has lost its createRequire banner - Pi's CommonJS dependencies " +
        "compile to a __require shim that throws on first use without it",
    );
    return;
  }
  if (/import\("@earendil-works\/pi-coding-agent"\)/.test(source)) {
    fail(
      "the daemon bundle leaves @earendil-works/pi-coding-agent as a runtime import - a " +
        "packaged app has no node_modules to resolve it from",
    );
    return;
  }
  if (!source.includes("createAgentSessionServices")) {
    fail("the daemon bundle does not carry the pinned Pi SDK at all");
    return;
  }

  const pkg = JSON.parse(await readFile(resolve("package.json"), "utf8"));
  const script = pkg.scripts?.["build:server"];
  if (typeof script !== "string") {
    fail("build:server could not be read out of package.json - has it been renamed?");
    return;
  }
  // Resolved BEFORE the temp directory exists, so its failure path has nothing to clean up.
  // It used to sit between the build and the try/finally that removes `out`, which left the
  // built bundle on disk whenever the name could not be scraped.
  const overrideEnv = await piSdkModuleEnvName();
  if (!overrideEnv) return;
  const out = join(await mkdtemp(join(tmpdir(), "mc-pi-sdk-")), "pi-sdk-deps.mjs");
  // Every flag the daemon bundle is built with, minus the entry and its destination.
  const flags = splitScriptArgs(script).filter(
    (arg) => arg.startsWith("--") && !arg.startsWith("--outfile"),
  );
  // The installed esbuild EXECUTABLE, not `node <path>`: the package's `bin/esbuild` is a
  // platform binary rather than a script, and running it through node parses Mach-O as
  // JavaScript. `npm run build` spends the same file.
  const built = await run(resolve("node_modules/.bin/esbuild"), [
    "test/helpers/pi-oauth-probe.ts",
    ...flags,
    `--outfile=${out}`,
  ]);
  if (built.code !== 0) {
    fail(`the Pi driver's vendor seam does not bundle with the daemon's own flags`);
    console.error(built.output.trimEnd());
    await rm(join(out, ".."), { recursive: true, force: true });
    return;
  }
  // `defaultPiSdkDeps.load()` consults `MISSION_PI_SDK_MODULE` first, which is how the
  // browser suite points every daemon at a fake. If that override is set in the environment
  // this smoke runs in, the probe below would load the FAKE, pass every check, and report
  // that the pinned vendor package loads - without ever evaluating it. Cleared for the
  // duration and restored after: this check is about the bundle, so its answer must not
  // depend on a redirection whose whole purpose is to replace the thing being checked.
  const override = process.env[overrideEnv];
  delete process.env[overrideEnv];
  try {
    const { defaultPiSdkDeps, verifyBundledOAuth } = await import(pathToFileURL(out).href);
    const sdk = await defaultPiSdkDeps.load();
    for (const name of [
      "agentDir",
      "hasTrustRequiringProjectResources",
      "projectTrust",
      "findSessionFile",
      "createRuntime",
    ]) {
      if (typeof sdk[name] !== "function") {
        fail(`the bundled Pi SDK projection is missing ${name}`);
        return;
      }
    }
    // Evaluating the vendor's own module body is the whole point: `getAgentDir` is the
    // cheapest call that proves it ran, and it only composes a path.
    if (!sdk.agentDir()) {
      fail("the bundled Pi SDK could not resolve Pi's agent directory");
      return;
    }
    await verifyBundledOAuth(dirname(out));
    console.log("[smoke] bundled Pi SDK loads and derives OpenAI Codex and Anthropic OAuth auth without network or provider sidecars");
  } catch (err) {
    fail(`the bundled Pi SDK could not be loaded (${err instanceof Error ? err.message : err})`);
  } finally {
    if (override !== undefined) process.env[overrideEnv] = override;
    await rm(join(out, ".."), { recursive: true, force: true });
  }
}

/**
 * The name of the variable that redirects the Pi SDK, read out of the driver's own module.
 *
 * Scraped rather than restated, for the reason `declaredMcpTools` is: a second spelling of a
 * name whose whole job is to redirect something is a second spelling that can drift, and the
 * drift here would be silent - this probe would clear a variable nobody sets and go on
 * loading the fake. A name it cannot find is a FAILURE, never a skip.
 */
async function piSdkModuleEnvName() {
  const source = await readFile(resolve("src/server/harness/pi/sdk-deps.ts"), "utf8");
  const name = /export const PI_SDK_MODULE_ENV = "([A-Z0-9_]+)"/.exec(source)?.[1];
  if (!name) {
    fail("PI_SDK_MODULE_ENV could not be read out of src/server/harness/pi/sdk-deps.ts");
    return null;
  }
  return name;
}

/**
 * Split an `npm run` script into argv the way a shell would, honouring double quotes.
 *
 * A character walk rather than a regex, because the one flag that matters here contains
 * both spaces and quotes: `--banner:js="import{createRequire as ...}"`. A `\S+` tokenizer
 * cuts it in half at the first space and the probe then builds without the banner - which
 * would have it pass while the shipped bundle failed, the exact inversion this probe is
 * supposed to prevent.
 */
function splitScriptArgs(script) {
  const args = [];
  let current = "";
  let started = false;
  let quoted = false;
  for (const char of script) {
    if (char === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (!quoted && /\s/.test(char)) {
      if (started) args.push(current);
      current = "";
      started = false;
      continue;
    }
    current += char;
    started = true;
  }
  if (started) args.push(current);
  return args;
}

/** Run a command to completion, collecting both streams. Used only by the probe above. */
async function run(command, args) {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  // `error` as well as `exit`, for the reason `smokeMcp` already listens for it: a command
  // that cannot be STARTED emits `error` and may never emit `exit`, so a promise waiting
  // only on the latter can hang for ever - and an `error` with no listener is an uncaught
  // exception that kills the smoke with an ENOENT instead of the failure it was written to
  // report.
  const code = await new Promise((r) => {
    child.on("error", (err) => {
      output += `${command} could not be started (${err.message})\n`;
      r(1);
    });
    child.on("exit", (value) => r(value ?? 1));
  });
  return { code, output };
}

async function smokeDetachedUpdateHelper() {
  const root = await mkdtemp(join(tmpdir(), "mission-helper-smoke-"));
  try {
    const packaging = await readFile(new URL("../electron-builder.yml", import.meta.url), "utf8");
    for (const file of UPDATE_HELPER_FILES) {
      const included = packaging.includes(`  - ${file}\n`) || (file.startsWith("dist/") && packaging.includes("  - dist/**/*\n"));
      if (!included) throw new Error(`Detached dependency missing from package: ${file}`);
      const target = join(root, file);
      await mkdir(dirname(target), {recursive: true});
      await copyFile(new URL(`../${file}`, import.meta.url), target);
    }
    const result = await run(process.execPath, [join(root, "scripts/apply-update.mjs"), "--target-tag", "v1.0.0"]);
    if (result.code !== 1 || !result.output.includes("missing sourceClone")) throw new Error("The detached helper could not load its complete dependency graph.");
    console.log("[smoke] detached update helper loads with only its packaged copy inventory");
    const binary = await run(process.execPath, [join(root, "scripts/install-binary.mjs")]);
    if (binary.code !== 1 || !binary.output.includes("Use scripts/install.sh")) throw new Error("The binary installer could not load its packaged dependency graph.");
    console.log("[smoke] binary installer loads its packaged graph and refuses an unverified host-runtime launch");
    const worker = join(root, "update-binary-worker.cjs");
    await copyFile(new URL("../dist/main/update-binary-worker.cjs", import.meta.url), worker);
    const prepared = await run(process.execPath, [worker]);
    if (prepared.code !== 0) throw new Error("The binary preparation worker could not load without checkout dependencies.");
    console.log("[smoke] binary preparation worker loads standalone without a checkout or node_modules");
  } catch (error) { fail(String(error)); }
  finally { await rm(root, {recursive: true, force: true}); }
}

/**
 * Prove `npm run build:modv2` left the standalone v2 copy in the shape Claude Code loads with
 * `--plugin-dir`. The marketplace setup stages, which carries v2 alone, is checked with the mod build above.
 */
async function smokeModV2Build() {
  const pluginDir = resolve("dist/modv2/mission-controller");
  const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
  try {
    const pkg = await readJson(resolve("package.json"));
    const plugin = await readJson(join(pluginDir, ".claude-plugin", "plugin.json"));
    if (plugin.name !== "mission-controller") throw new Error(`plugin.json names ${plugin.name}`);
    if (plugin.version !== pkg.version) throw new Error(`plugin.json version ${plugin.version} is not the app's ${pkg.version}`);
    if (!Number.isInteger(plugin.modApi)) throw new Error("plugin.json has no integer modApi");
    if (!existsSync(join(pluginDir, plugin.types))) throw new Error(`plugin.json names types ${plugin.types}, which does not exist`);
    const hooks = await readJson(join(pluginDir, "hooks", "hooks.json"));
    if (!Array.isArray(hooks.modules) || hooks.modules.length !== 1) throw new Error("hooks.json must name exactly one module");
    if (!existsSync(join(pluginDir, "hooks", hooks.modules[0]))) throw new Error(`hooks.json names ${hooks.modules[0]}, which does not exist`);
    for (const surface of ["pulse-dot.js", "working-glyph.js"]) {
      if (!existsSync(join(pluginDir, "hooks", surface))) throw new Error(`hooks/${surface} is missing`);
    }
    const checked = await readJson(join(pluginDir, "hooks", "mod-calls.json"));
    const bundleSha256 = createHash("sha256").update(await readFile(join(pluginDir, "hooks", "register.js"))).digest("hex");
    if (checked.checked !== true || checked.bundleSha256 !== bundleSha256) throw new Error("hooks/mod-calls.json does not vouch for this register.js");
  } catch (error) {
    fail(`the built mod v2 is not in the expected shape: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  console.log("[smoke] the standalone mod v2 is in the expected shape");
  if (spawnSync("claude", ["--version"], { stdio: "ignore" }).status !== 0) {
    console.log("[smoke] claude is not installed; skipping claude plugin validate for v2");
    return;
  }
  const validated = spawnSync("claude", ["plugin", "validate", pluginDir], { encoding: "utf8" });
  if (validated.status !== 0) fail(`claude plugin validate rejected the built mod v2:\n${validated.stdout}${validated.stderr}`);
  else console.log("[smoke] claude plugin validate accepts the built mod v2");
}

await smokeDetachedUpdateHelper();
await smokeNativeKeepAwake();
await smokeNativeKeychain();
await smokeDesktopBackgroundPaths();
await smokeDaemon();
await smokeDatabasePreparation();
await smokeMcp();
await smokeSatellitePaths();
smokeModCalls();
await smokeModBuild();
await smokeModV2Build();
// The optional wrapper ships under dist/**/*, alongside the other satellites.
if (!existsSync(resolve("dist/satellites/harness-statusline.mjs"))) fail("the shipped statusline wrapper is missing");
else {
  const env = {...process.env, MISSION_HOME: await mkdtemp(join(tmpdir(), "mission-statusline-smoke-")), MISSION_HEADLESS:"1"};
  delete env.MISSION_STATUSLINE_INNER;
  try {
    const child = spawn(process.execPath, [resolve("dist/satellites/harness-statusline.mjs")], {env, stdio:["pipe","pipe","pipe"]});
    child.stdin.on("error", () => {});
    child.stdin.end("{}");
    const timer = setTimeout(() => child.kill("SIGKILL"), BOOT_TIMEOUT_MS);
    const code = await new Promise((done) => {child.once("error",()=>done(1)); child.once("exit",done);});
    clearTimeout(timer);
    if (code !== 0) fail("the shipped statusline wrapper did not start");
    else console.log("[smoke] shipped statusline wrapper executes without an implicit third-party command");
  } finally { await rm(env.MISSION_HOME, {recursive:true,force:true}); }
}
await smokePiSdkBundle();
try {
  await (await import("./smoke-factory-sdk.mjs")).smokeFactorySdk();
} catch (error) {
  fail(`Factory Droid probe: ${error instanceof Error ? error.message : String(error)}`);
}
await smokeMermaidRenderer();
await smokeCopilotDocsIndex();
// This server is a separate capability boundary from the Mission MCP smoke above.
try {
  await (await import("./smoke-repository-mcp.mjs")).smokeRepositoryMcp();
} catch (error) {
  fail(`repository MCP: ${error instanceof Error ? error.message : String(error)}`);
}

if (process.exitCode) process.exit(process.exitCode);
console.log("[smoke] ok");
