import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-setup-install-route-");
process.env.MISSION_HOME = home;

const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { HOOK_INSTALL_REMEDY, SETUP_DEPENDENCY_INFO } = await import("../src/shared/setup-catalog.ts");
const { setupInstallerShell } = await import("../src/server/setup/install.ts");
type ActiveSetupDependencyId = import("../src/shared/setup-catalog.ts").ActiveSetupDependencyId;
type SetupRemedy = import("../src/shared/setup-catalog.ts").SetupRemedy;
type SetupInstallRouteDeps = import("../src/server/setup/install.ts").SetupInstallRouteDeps;
type TerminalBackendId = import("../src/shared/terminal.ts").TerminalBackendId;
type TerminalLaunchSpec = import("../src/server/terminal/targets.ts").TerminalLaunchSpec;

const LOOPBACK = { host: "127.0.0.1:7317", "content-type": "application/json" };

const { closeDb } = await import("../src/server/db.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

interface LaunchCall extends TerminalLaunchSpec {
  backend: TerminalBackendId;
}

function catalogWith(id: ActiveSetupDependencyId, remedy: SetupRemedy) {
  return {
    ...SETUP_DEPENDENCY_INFO,
    [id]: { ...SETUP_DEPENDENCY_INFO[id], remedy },
  };
}

test("Node Setup opens the catalog-owned Homebrew remedy and reports launch refusal", async () => {
  const calls: LaunchCall[] = [];
  const response = await post(appFor({ calls }), { id: "node-runtime", backend: "cmux" });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, "Install Node.js");
  assert.deepEqual(calls[0]!.argv, ["/bin/sh", "-c", setupInstallerShell(["brew", "install", "node"])]);
  const refused = await post(appFor({ calls: [], launchResult: { ok: false, label: "cmux", status: 409, error: "cmux is not running. Open it and try again." } }), { id: "node-runtime", backend: "cmux" });
  assert.equal(refused.status, 409);
  assert.match((await refused.json() as { detail: string }).detail, /Open it and try again/);
});

function appFor({
  calls,
  launchResult = { ok: true, label: "cmux", status: 200 },
  install = {},
}: {
  calls: LaunchCall[];
  launchResult?: { ok: boolean; label: string; error?: string; status: number };
  install?: SetupInstallRouteDeps;
}) {
  const registry = new Registry();
  const launcher = async (backend: TerminalBackendId, spec: TerminalLaunchSpec) => {
    calls.push({ backend, ...spec });
    return { ...launchResult, homeName: spec.name };
  };
  return buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    launchSessionTerminal: launcher,
    setupInstallDeps: {
      catalog: SETUP_DEPENDENCY_INFO,
      homeDir: home,
      listRepoRoots: async () => ["/verified"],
      listProviderInstallers: async (provider, roots) => ({
        provider,
        supported: true,
        runtime: {
          id: "node",
          label: "Node.js",
          current: "26.7.0",
          requirement: ">=26.0.0",
          supported: true,
          detail: "Installer runtime ready.",
        },
        detail: "One verified local installer checkout found.",
        candidates: roots.slice(0, 1).map((checkout) => ({
          provider,
          checkout,
          remote: "github.com/mancej/ai-conductor",
          version: "test",
          changes: [],
        })),
      }),
      prepareProviderInstaller: async (provider, checkout) => ({
        ok: true,
        candidate: {
          provider,
          checkout,
          remote: "github.com/mancej/ai-conductor",
          version: "test",
          changes: [],
        },
        argv: [`${checkout}/bin/install`],
        cwd: checkout,
        title: "Install ai-conductor",
        terminalEnv: { PATH: `${checkout}/bin` },
      }),
      // The provider remedies here are ai-conductor's, which the shipped build hides; this file
      // tests the remedy itself. `conductor-integration-switch.test.ts` pins the refusal.
      conductorIntegration: () => true,
      ...install,
    },
  });
}

function post(app: ReturnType<typeof buildApp>, body: unknown): Promise<Response> {
  return Promise.resolve(app.request("/api/setup/install", {
    method: "POST",
    headers: LOOPBACK,
    body: JSON.stringify(body),
  }));
}

test("the setup install schema refuses malformed shape and unknown ids before launch", async () => {
  const calls: LaunchCall[] = [];
  const app = appFor({ calls });
  for (const body of [
    { id: "unknown", backend: "cmux" },
    { id: 17, backend: "cmux" },
    { id: "wezterm" },
    { id: "wezterm", backend: "unknown" },
    { id: "ai-conductor", backend: "cmux", checkout: "" },
    { id: "ai-conductor", backend: "cmux", checkout: "/browser/path" },
    { id: "wezterm", backend: "cmux", argv: ["brew", "install", "wezterm"] },
    { id: "pi-integration", backend: "cmux" },
    { id: "pi-integration", checkout: "/browser/path" },
  ]) {
    assert.equal((await post(app, body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(calls, []);
});

test("Pi install route preserves a foreign extension without repair or terminal launch", async () => {
  const previous = process.env.PI_EXTENSIONS_DIR;
  const extensions = mkdtempSync(join(home, "pi-route-"));
  const entry = join(extensions, "mission-control.js");
  writeFileSync(entry, "existing operator extension");
  process.env.PI_EXTENSIONS_DIR = extensions;
  try {
    const calls: LaunchCall[] = [];
    const response = await post(appFor({ calls }), { id: "pi-integration" });
    assert.equal(response.status, 409);
    const body = await response.json() as { ok: boolean; id: string; detail: string };
    assert.equal(body.ok, false);
    assert.equal(body.id, "pi-integration");
    assert.match(body.detail, /Move the foreign entry before installing from Setup/);
    assert.equal(readFileSync(entry, "utf8"), "existing operator extension");
    assert.deepEqual(calls, []);
  } finally {
    if (previous === undefined) delete process.env.PI_EXTENSIONS_DIR;
    else process.env.PI_EXTENSIONS_DIR = previous;
    rmSync(extensions, { recursive: true, force: true });
  }
});

test("the route refuses inert remedies before launch", async () => {
  const calls: LaunchCall[] = [];
  const app = appFor({ calls });
  const link = await post(app, { id: "codex-cli", backend: "cmux" });
  assert.equal(link.status, 409);
  assert.match(await link.text(), /opens a link/);

  const skill = appFor({
    calls,
    install: { catalog: catalogWith("codex-cli", { kind: "skill", command: "/setup" }) },
  });
  const skillResponse = await post(skill, { id: "codex-cli", backend: "cmux" });
  assert.equal(skillResponse.status, 409);
  assert.match(await skillResponse.text(), /must run inside a session/);

  // A retired id is still a valid append-only name, but it has no catalog entry and nothing to run.
  const retired = await post(skill, { id: "voice-previews", backend: "cmux" });
  assert.equal(retired.status, 404);
  assert.match(await retired.text(), /retired and has nothing to run/);

  // A service starts inside the daemon. `POST /api/setup/service` owns it, and this route
  // must not open a window that would have nothing to show.
  const service = appFor({
    calls,
    install: {
      catalog: catalogWith("herdr", {
        kind: "service",
        service: "herdr-server",
        label: "Start the Herdr server",
        note: "Start it now.",
      }),
    },
  });
  const serviceResponse = await post(service, { id: "herdr", backend: "cmux" });
  assert.equal(serviceResponse.status, 409);
  assert.match(await serviceResponse.text(), /starts a background service and opens no terminal/);

  // Mission Control's own integrations are installed in-process by the desktop app. A request
  // naming one here has nothing to run, and never reaches its copy-only fallback argv either.
  const integrations = appFor({
    calls,
    install: { catalog: catalogWith("codex-cli", HOOK_INSTALL_REMEDY) },
  });
  const integrationsResponse = await post(integrations, { id: "codex-cli", backend: "cmux" });
  assert.equal(integrationsResponse.status, 409);
  const integrationsBody = await integrationsResponse.json() as { ok: boolean; outcome: string; detail: string };
  assert.equal(integrationsBody.ok, false);
  assert.equal(integrationsBody.outcome, "refused");
  assert.equal(integrationsBody.detail, "This setup remedy is installed by the Mission Control desktop app and opens no terminal.");
  assert.deepEqual(calls, []);
});

test("a provider remedy delegates through server verification and preserves its argv and cwd", async () => {
  const calls: LaunchCall[] = [];
  const listed: Array<{ provider: string; roots: readonly string[] }> = [];
  const prepared: Array<{ provider: string; checkout: string; roots: readonly string[] }> = [];
  const app = appFor({
    calls,
    install: {
      listRepoRoots: async () => ["/workspace/a", "/workspace/b"],
      listProviderInstallers: async (provider, roots) => {
        listed.push({ provider, roots });
        return {
          provider,
          supported: true,
          runtime: {
            id: "node",
            label: "Node.js",
            current: "26.7.0",
            requirement: ">=26.0.0",
            supported: true,
            detail: "Installer runtime ready.",
          },
          detail: "One verified local installer checkout found.",
          candidates: [{
            provider,
            checkout: "/verified",
            remote: "github.com/mancej/ai-conductor",
            version: "test",
            changes: [],
          }],
        };
      },
      prepareProviderInstaller: async (provider, checkout, roots) => {
        prepared.push({ provider, checkout, roots });
        return {
          ok: true,
          candidate: {
            provider,
            checkout,
            remote: "github.com/mancej/ai-conductor",
            version: "test",
            changes: [],
          },
          argv: ["/verified/bin/install"],
          cwd: "/verified",
          title: "Verified installer",
          terminalEnv: { PATH: "/verified/bin" },
        };
      },
    },
  });
  const response = await post(app, {
    id: "ai-conductor",
    backend: "cmux",
  });
  assert.equal(response.status, 200);
  assert.deepEqual(listed, [{
    provider: "ai-conductor",
    roots: ["/workspace/a", "/workspace/b"],
  }]);
  assert.deepEqual(prepared, [{
    provider: "ai-conductor",
    checkout: "/verified",
    roots: ["/workspace/a", "/workspace/b"],
  }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.cwd, "/verified");
  assert.equal(calls[0]?.name, "Verified installer");
  assert.deepEqual(calls[0]?.argv, [
    "/bin/sh",
    "-c",
    setupInstallerShell(["/usr/bin/env", "PATH=/verified/bin", "/verified/bin/install"]),
  ]);
});

test("a provider remedy refuses ambiguous daemon-owned candidates before preparation", async () => {
  const calls: LaunchCall[] = [];
  let preparations = 0;
  const app = appFor({
    calls,
    install: {
      listProviderInstallers: async (provider) => ({
        provider,
        supported: true,
        runtime: {
          id: "node",
          label: "Node.js",
          current: "26.7.0",
          requirement: ">=26.0.0",
          supported: true,
          detail: "Installer runtime ready.",
        },
        detail: "Two verified local installer checkouts found.",
        candidates: ["/one", "/two"].map((checkout) => ({
          provider,
          checkout,
          remote: "github.com/mancej/ai-conductor",
          version: "test",
          changes: [],
        })),
      }),
      prepareProviderInstaller: async () => {
        preparations += 1;
        return { ok: false, error: "must not prepare" };
      },
    },
  });
  const response = await post(app, { id: "ai-conductor", backend: "cmux" });
  assert.equal(response.status, 409);
  assert.match(await response.text(), /Multiple verified installer checkouts/);
  assert.equal(preparations, 0);
  assert.deepEqual(calls, []);
});

test("a provider verification refusal reaches the operator and never reaches the terminal", async () => {
  const calls: LaunchCall[] = [];
  const app = appFor({
    calls,
    install: {
      prepareProviderInstaller: async () => ({
        ok: false,
        error: "That checkout is no longer a verified installer candidate.",
      }),
    },
  });
  const response = await post(app, {
    id: "ai-conductor",
    backend: "cmux",
  });
  assert.equal(response.status, 409);
  assert.match(await response.text(), /no longer a verified installer candidate/);
  assert.deepEqual(calls, []);
});

test("a bad future catalog command is refused by the runtime guard before launch", async () => {
  const calls: LaunchCall[] = [];
  const app = appFor({
    calls,
    install: {
      catalog: catalogWith("wezterm", {
        kind: "command",
        purpose: "install",
        argv: ["npm", "exec", "arbitrary-code"],
        note: "bad future edit",
      }),
    },
  });
  const response = await post(app, { id: "wezterm", backend: "cmux" });
  assert.equal(response.status, 409);
  assert.match(await response.text(), /outside Mission Control's approved install grammar/);
  assert.deepEqual(calls, []);
});

test("a command remedy launches the exact catalog argv in the hold-open wrapper from home", async () => {
  const calls: LaunchCall[] = [];
  const app = appFor({ calls });
  const response = await post(app, { id: "wezterm", backend: "cmux" });
  const body = await response.json() as { outcome: string; detail: string };
  assert.equal(response.status, 200);
  assert.equal(body.outcome, "opened");
  assert.match(body.detail, /Watch it finish and read its exit code/);
  assert.deepEqual(calls, [{
    backend: "cmux",
    name: "Install WezTerm",
    cwd: home,
    argv: [
      "/bin/sh",
      "-c",
      setupInstallerShell(["brew", "install", "--cask", "wezterm"]),
    ],
  }]);
});

test("terminal outcomes preserve status and the launcher's exact sentence", async () => {
  for (const expected of [
    { status: 404, outcome: "refused" },
    { status: 409, outcome: "refused" },
    { status: 502, outcome: "refused" },
    { status: 504, outcome: "maybe-opening" },
  ] as const) {
    const calls: LaunchCall[] = [];
    const sentence = `launcher sentence ${expected.status}`;
    const app = appFor({
      calls,
      launchResult: { ok: false, label: "cmux", error: sentence, status: expected.status },
    });
    const response = await post(app, { id: "wezterm", backend: "cmux" });
    const body = await response.json() as { outcome: string; detail: string };
    assert.equal(response.status, expected.status);
    assert.equal(body.outcome, expected.outcome);
    assert.equal(body.detail, sentence);
    assert.equal(calls.length, 1);
  }
});


test("Pi Setup uses the injected installer and preserves conflict versus operational status", async () => {
  for (const result of [
    { ok: true, detail: "Installed" },
    { ok: false, status: 409, detail: "Already enabled" },
    { ok: false, status: 500, detail: "Bundle could not load" },
  ] as const) {
    let installs = 0;
    const calls: LaunchCall[] = [];
    const app = appFor({ calls, install: { installPiExtension: async () => { installs++; return result; } } });
    const response = await post(app, { id: "pi-integration" });
    assert.equal(response.status, result.ok ? 200 : result.status);
    assert.deepEqual(await response.json(), { ...result, id: "pi-integration" });
    assert.equal(installs, 1);
    assert.deepEqual(calls, []);
  }
});

test("Pi Setup rejects cross-site simple requests and foreign origins before installation", async () => {
  let installs = 0;
  const app = appFor({ calls: [], install: { installPiExtension: async () => { installs++; return { ok: true, detail: "Installed" }; } } });
  for (const headers of [
    { ...LOOPBACK, "content-type": "text/plain" },
    { ...LOOPBACK, origin: "https://attacker.example" },
    { ...LOOPBACK, origin: "null" },
    { ...LOOPBACK, origin: "http://localhost.attacker.example" },
    { ...LOOPBACK, origin: "http://localhost:7317/extra" },
    { ...LOOPBACK, host: "attacker.example", origin: "http://localhost:7317" },
  ]) {
    const response = await app.request("http://127.0.0.1:7317/api/setup/install", { method: "POST", headers, body: JSON.stringify({ id: "pi-integration" }) });
    assert.equal(response.status, 403, JSON.stringify(headers));
  }
  assert.equal(installs, 0);
  for (const origin of ["http://127.0.0.1:7317", "http://localhost:5173", "http://[::1]:7317"]) {
    const response = await app.request("http://127.0.0.1:7317/api/setup/install", { method: "POST", headers: { ...LOOPBACK, origin }, body: JSON.stringify({ id: "pi-integration" }) });
    assert.equal(response.status, 200, origin);
  }
  assert.equal(installs, 3);
});

test("the acli sign-in opens the binary the daemon resolves, labelled as a sign-in", async () => {
  const calls: LaunchCall[] = [];
  const response = await post(appFor({
    calls,
    install: { resolveExecutable: async (id) => id === "acli" ? "/opt/tools/acli" : null },
  }), { id: "acli-auth", backend: "cmux" });
  assert.equal(response.status, 200);
  assert.match((await response.json() as { detail: string }).detail, /opened the sign-in/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, "Sign in: Atlassian CLI sign-in");
  assert.equal(calls[0]!.cwd, home);
  // The resolved path replaces the program word, so an override and the terminal agree.
  assert.deepEqual(calls[0]!.argv, [
    "/bin/sh",
    "-c",
    setupInstallerShell(["/opt/tools/acli", "jira", "auth", "login", "--web"], "sign-in"),
  ]);
  assert.match(calls[0]!.argv[2]!, /\[sign-in exited %s\]/);
});

test("the CodeRabbit sign-in opens the coderabbit the daemon resolves", async () => {
  const calls: LaunchCall[] = [];
  const response = await post(appFor({
    calls,
    install: { resolveExecutable: async (id) => id === "coderabbit" ? "/opt/homebrew/bin/coderabbit" : null },
  }), { id: "coderabbit-auth", backend: "cmux" });
  assert.equal(response.status, 200);
  assert.match((await response.json() as { detail: string }).detail, /opened the sign-in/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, "Sign in: CodeRabbit CLI sign-in");
  assert.deepEqual(calls[0]!.argv, [
    "/bin/sh",
    "-c",
    // HOME pinned to the daemon's home: the terminal app's own HOME may differ, and the
    // daemon reads CodeRabbit's stored credentials from its effective HOME.
    setupInstallerShell(["/usr/bin/env", `HOME=${home}`, "/opt/homebrew/bin/coderabbit", "auth", "login"], "sign-in"),
  ]);
});

test("gh sign-in opens the gh the daemon resolves, pinned to the daemon's home, while repository-clone is on", async () => {
  const calls: LaunchCall[] = [];
  const response = await post(appFor({
    calls,
    install: {
      flagEnabled: (id) => id === "repository-clone",
      resolveExecutable: async (id) => id === "gh" ? "/opt/homebrew/bin/gh" : null,
    },
  }), { id: "gh-auth", backend: "cmux" });
  assert.equal(response.status, 200);
  assert.match((await response.json() as { detail: string }).detail, /opened the sign-in/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, "Sign in: GitHub authentication");
  // HOME is the daemon's: the `gh auth status` probe reads the daemon's home, not the terminal app's.
  assert.deepEqual(calls[0]!.argv, [
    "/bin/sh",
    "-c",
    setupInstallerShell(["/usr/bin/env", `HOME=${home}`, "/opt/homebrew/bin/gh", "auth", "login", "--web", "--hostname", "github.com"], "sign-in"),
  ]);
});

test("gh sign-in is refused before any terminal opens when gh cannot be found", async () => {
  const calls: LaunchCall[] = [];
  const response = await post(appFor({
    calls,
    install: { flagEnabled: (id) => id === "repository-clone", resolveExecutable: async () => null },
  }), { id: "gh-auth", backend: "cmux" });
  assert.equal(response.status, 409);
  assert.deepEqual(calls, []);
});

test("with repository-clone off the gh-auth row is still a link and the route runs nothing", async () => {
  const calls: LaunchCall[] = [];
  const response = await post(appFor({
    calls,
    install: { flagEnabled: () => false, resolveExecutable: async () => "/opt/homebrew/bin/gh" },
  }), { id: "gh-auth", backend: "cmux" });
  assert.equal(response.status, 409);
  assert.match((await response.json() as { detail: string }).detail, /opens a link/);
  assert.deepEqual(calls, []);
});

test("the CodeRabbit sign-in is refused before any terminal opens when coderabbit cannot be found", async () => {
  const calls: LaunchCall[] = [];
  const response = await post(appFor({
    calls,
    install: { resolveExecutable: async () => null },
  }), { id: "coderabbit-auth", backend: "cmux" });
  assert.equal(response.status, 409);
  const body = await response.json() as { ok: boolean; outcome: string; detail: string };
  assert.equal(body.ok, false);
  assert.equal(body.outcome, "refused");
  assert.match(body.detail, /coderabbit is not installed.*Install it first/);
  assert.deepEqual(calls, []);
});

test("the Antigravity sign-in follows the gemini-integration preview flag and never resolves agy while it is off", async () => {
  const resolved: string[] = [];
  const resolveExecutable = async (id: string) => {
    resolved.push(id);
    return id === "agy" ? "/opt/homebrew/bin/agy" : null;
  };
  const off: LaunchCall[] = [];
  const refused = await post(appFor({
    calls: off,
    install: { resolveExecutable, flagEnabled: (flag) => flag !== "gemini-integration" },
  }), { id: "agy-auth", backend: "cmux" });
  assert.equal(refused.status, 404);
  const body = await refused.json() as { ok: boolean; outcome: string; detail: string };
  assert.equal(body.ok, false);
  assert.equal(body.outcome, "refused");
  assert.match(body.detail, /preview feature that is off/);
  assert.deepEqual(off, []);
  assert.deepEqual(resolved, []);

  const on: LaunchCall[] = [];
  const opened = await post(appFor({
    calls: on,
    install: { resolveExecutable, flagEnabled: () => true },
  }), { id: "agy-auth", backend: "cmux" });
  assert.equal(opened.status, 200);
  assert.equal(on.length, 1);
  assert.deepEqual(on[0]!.argv, [
    "/bin/sh",
    "-c",
    setupInstallerShell(["/usr/bin/env", `HOME=${home}`, "/opt/homebrew/bin/agy", "acp", "--login"], "sign-in"),
  ]);
});

test("the Herdr and CodeRabbit installs are Homebrew commands inside the install grammar", async () => {
  for (const [id, argv] of [
    ["herdr", ["brew", "install", "herdr"]],
    ["coderabbit-cli", ["brew", "install", "--cask", "coderabbit"]],
  ] as const) {
    const calls: LaunchCall[] = [];
    const response = await post(appFor({ calls }), { id, backend: "cmux" });
    assert.equal(response.status, 200, id);
    assert.deepEqual(calls[0]!.argv, ["/bin/sh", "-c", setupInstallerShell(argv)], id);
  }
});

test("the acli sign-in is refused before any terminal opens when acli cannot be found", async () => {
  const calls: LaunchCall[] = [];
  const response = await post(appFor({
    calls,
    install: { resolveExecutable: async () => null },
  }), { id: "acli-auth", backend: "cmux" });
  assert.equal(response.status, 409);
  assert.match((await response.json() as { detail: string }).detail, /acli is not installed.*Install it first/);
  assert.deepEqual(calls, []);
});

test("a sign-in remedy outside the closed list is refused, and the acli install is tap-qualified", async () => {
  const calls: LaunchCall[] = [];
  const refusedApp = appFor({
    calls,
    install: {
      resolveExecutable: async () => "/opt/tools/acli",
      catalog: catalogWith("acli-auth", {
        kind: "command",
        purpose: "sign-in",
        argv: ["acli", "jira", "auth", "logout"],
        note: "bad future edit",
      }),
    },
  });
  const refused = await post(refusedApp, { id: "acli-auth", backend: "cmux" });
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /not one of Mission Control's approved sign-in commands/);
  assert.deepEqual(calls, []);

  const installs: LaunchCall[] = [];
  const installed = await post(appFor({ calls: installs }), { id: "acli-cli", backend: "cmux" });
  assert.equal(installed.status, 200);
  assert.equal(installs[0]!.name, "Install Atlassian CLI");
  assert.deepEqual(installs[0]!.argv, ["/bin/sh", "-c", setupInstallerShell(["brew", "install", "atlassian/acli/acli"])]);
});

test("a terminal that refuses the acli sign-in reports a sign-in refusal, not an installer one", async () => {
  const calls: LaunchCall[] = [];
  const response = await post(appFor({
    calls,
    launchResult: { ok: false, label: "cmux", status: 409 },
    install: { resolveExecutable: async () => "/opt/tools/acli" },
  }), { id: "acli-auth", backend: "cmux" });
  assert.equal(response.status, 409);
  const body = await response.json() as { ok: boolean; outcome: string; detail: string };
  assert.equal(body.ok, false);
  assert.equal(body.outcome, "refused");
  assert.equal(body.detail, "cmux could not open the sign-in terminal.");
  // The daemon did try the resolved acli, so the refusal is the terminal's, not a lookup's.
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, "Sign in: Atlassian CLI sign-in");
});
