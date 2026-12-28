import assert from "node:assert/strict";
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, relative, sep } from "node:path";
import test from "node:test";

import { executableSpec } from "../src/server/executables/catalog.ts";
import {
  EXECUTABLE_REFRESH_COOLDOWN_MS,
  ExecutableLocator,
  probeLoginShellPath,
  type LoginShellResult,
} from "../src/server/executables/locator.ts";
import { tempDir } from "./temp-root.mjs";

function executable(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, 0o755);
  return path;
}

/** The predicate the locator uses in production, restated so the fixture can bound it. */
function executableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

interface Fixture {
  root: string;
  env: NodeJS.ProcessEnv;
  /** Pass as `executable` to every locator built here - see the comment below. */
  executable(path: string): boolean;
  clean(): void;
}

/**
 * An isolated root, and a lookup that cannot see outside it.
 *
 * The confinement is the load-bearing half. The ladder's last rung is the platform's OS
 * defaults - `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin` and friends - and it is
 * unconditional by design, because the daemon has to find a tool that a login shell forgot
 * to export. That makes "is this tool absent?" a question about the DEVELOPER'S machine,
 * and half the cases in this file open on exactly that assertion: they seed nothing, expect
 * `null`, and then prove that a later probe or refresh is what made the tool appear.
 *
 * On a laptop with Pi installed at `/opt/homebrew/bin/pi` those cases resolved a REAL binary
 * on the first call and failed, while CI - which has none of these agents installed - stayed
 * green. The bug was never in the locator; it was a fixture that described a machine instead
 * of describing a scenario.
 *
 * So the injected predicate answers for this root only. It still runs the real access/stat
 * check inside it, which is what keeps `PATH lookup skips executable directories and selects
 * an executable file` proving that a lookup selects a FILE rather than merely a name.
 */
function fixture(): Fixture {
  const root = tempDir("mission-executable-locator-");
  return {
    root,
    env: { HOME: root, PATH: "", SHELL: join(root, "shell") },
    executable: (path) =>
      (path === root || path.startsWith(`${root}${sep}`)) && executableFile(path),
    clean: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("async initialization still reads the login shell after a synchronous startup consumer", async () => {
  const f = fixture();
  const loginBin = join(f.root, "login", "bin");
  const pi = executable(join(loginBin, "pi"));
  let probes = 0;
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => {
        probes += 1;
        return { path: loginBin, problem: null };
      },
    });
    assert.equal(locator.resolveSync(executableSpec("pi")), null);
    assert.equal((await locator.resolve(executableSpec("pi")))?.path, pi);
    assert.equal(probes, 1);
  } finally {
    f.clean();
  }
});

test("the deterministic path ladder records custom, manager, inherited, login, and OS provenance", async () => {
  const f = fixture();
  const custom = join(f.root, "custom");
  const inherited = join(f.root, "inherited");
  const login = join(f.root, "login");
  const xdg = join(f.root, "xdg");
  executable(join(custom, "git"));
  executable(join(inherited, "codex"));
  executable(join(login, "pi"));
  executable(join(xdg, "mise", "shims", "claude"));
  executable(join(xdg, "mise", "shims", "git"));
  executable(join(inherited, "git"));
  executable(join(login, "git"));
  Object.assign(f.env, {
    MISSION_EXECUTABLE_PATHS: custom,
    PATH: inherited,
    XDG_DATA_HOME: xdg,
  });
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => ({ path: login, problem: null }),
    });
    assert.equal((await locator.resolve(executableSpec("git")))?.source, "operator-directory");
    assert.equal((await locator.resolve(executableSpec("codex")))?.source, "inherited-path");
    assert.equal((await locator.resolve(executableSpec("pi")))?.source, "login-shell");
    assert.equal((await locator.resolve(executableSpec("claude")))?.source, "version-manager");
    assert.equal(locator.snapshot().path.split(delimiter)[0], custom);
  } finally {
    f.clean();
  }
});

for (const location of [
  [".local", "bin"],
  [".local", "share", "mise", "shims"],
  [".asdf", "shims"],
  [".volta", "bin"],
  ["go", "bin"],
]) {
  test(`${location.join("/")} outranks inherited and login-shell binaries across refreshes`, async () => {
    const f = fixture();
    const manager = join(f.root, ...location);
    const inherited = join(f.root, "system-bin");
    const login = join(f.root, "login-bin");
    const managedNode = executable(join(manager, "node"));
    executable(join(inherited, "node"));
    executable(join(login, "node"));
    f.env.PATH = [inherited, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter);
    try {
      const locator = new ExecutableLocator({
        env: f.env,
        executable: f.executable,
        probeLoginShell: async () => ({
          path: [login, "/usr/bin", manager, inherited].join(delimiter),
          problem: null,
        }),
      });
      // Synchronous startup, login-shell discovery, and refresh must agree.
      for (const phase of ["fallback", "initialize", "refresh"] as const) {
        if (phase === "initialize") await locator.initialize();
        if (phase === "refresh") await locator.refresh({ force: true });
        const resolved = locator.resolveSync(executableSpec("node"));
        assert.equal(resolved?.path, managedNode, phase);
        assert.equal(resolved?.source, "version-manager", phase);
        const path = locator.snapshot().path.split(delimiter);
        assert.equal(new Set(path).size, path.length, "directories are deduplicated");
        assert.ok(path.indexOf(manager) < path.indexOf(inherited));
        assert.ok(path.indexOf(manager) < path.indexOf("/usr/bin"));
        if (phase !== "fallback") assert.ok(path.indexOf(manager) < path.indexOf(login));
        assert.equal(resolved?.env.PATH, locator.snapshot().path);
      }
    } finally {
      f.clean();
    }
  });
}

test("gh follows the login shell's order when an older shim is also on the daemon PATH", async () => {
  const f = fixture();
  const shimDir = join(f.root, ".local", "share", "mise", "shims");
  const loginBin = join(f.root, "login-bin");
  const customBin = join(f.root, "custom");
  const shim = executable(join(shimDir, "gh"));
  const installed = executable(join(loginBin, "gh"));
  const override = executable(join(customBin, "gh"));
  f.env.PATH = shimDir;
  let loginPath = [loginBin, shimDir].join(delimiter);
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => ({ path: loginPath, problem: null }),
    });
    assert.equal((await locator.resolveCommand("gh"))?.path, installed);
    assert.equal((await locator.diagnostic("gh")).source, "login-shell");
    assert.equal((await locator.resolveCommand("gh", { env: { PATH: shimDir } }))?.path, shim);

    f.env.MISSION_EXECUTABLE_PATHS = customBin;
    await locator.refresh({ force: true });
    assert.equal((await locator.resolveCommand("gh"))?.path, override);

    f.env.MISSION_GH_BIN = shim;
    assert.equal((await locator.resolveCommand("gh"))?.path, shim);

    delete f.env.MISSION_EXECUTABLE_PATHS;
    delete f.env.MISSION_GH_BIN;
    loginPath = loginBin;
    rmSync(installed);
    await locator.refresh({ force: true });
    assert.equal((await locator.resolveCommand("gh"))?.path, shim);
  } finally {
    f.clean();
  }
});

/** Both halves of the rank: an installed agent wins, and a project-only tool is still found. */
test("a project-local node_modules/.bin never outranks an installed agent", async () => {
  const f = fixture();
  const projectBin = join(f.root, "checkout", "node_modules", ".bin");
  const xdg = join(f.root, "xdg");
  const installed = executable(join(f.root, "home", ".local", "bin", "codex"));
  const bundled = executable(join(projectBin, "codex"));
  // Carried only by the project tree.
  const projectOnly = executable(join(projectBin, "pi"));
  Object.assign(f.env, {
    // First on PATH, as npm writes it.
    PATH: [projectBin, join(f.root, "home", ".local", "bin")].join(delimiter),
    HOME: join(f.root, "home"),
    XDG_DATA_HOME: xdg,
  });
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => ({ path: null, problem: null }),
    });

    const codex = await locator.resolve(executableSpec("codex"));
    assert.equal(codex?.path, installed, "the operator's own install wins");
    assert.notEqual(codex?.path, bundled);
    // The known per-user location takes provenance even when inherited PATH includes it.
    assert.equal(codex?.source, "version-manager");

    // Still reachable, just last.
    const pi = await locator.resolve(executableSpec("pi"));
    assert.equal(pi?.path, projectOnly);
    assert.equal(pi?.source, "project-local");

    // The rewritten PATH children inherit agrees, not just the resolver.
    const order = locator.snapshot().path.split(delimiter);
    assert.ok(
      order.indexOf(projectBin) > order.indexOf(join(f.root, "home", ".local", "bin")),
      "the project bin is ranked after the installation directory",
    );
  } finally {
    f.clean();
  }
});

test("an ad hoc command carries no fabricated built-in identity", async () => {
  const f = fixture();
  const customBin = join(f.root, "custom");
  const command = executable(join(customBin, "repository-check"));
  f.env.PATH = customBin;
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => ({ path: null, problem: null }),
    });
    const resolved = await locator.resolveCommand("repository-check");
    assert.equal(resolved?.path, command);
    assert.equal(resolved?.id, null);
    assert.equal(resolved?.source, "inherited-path");
  } finally {
    f.clean();
  }
});

test("PATH lookup skips executable directories and selects an executable file", async () => {
  const f = fixture();
  const first = join(f.root, "first");
  const second = join(f.root, "second");
  mkdirSync(join(first, "pi"), { recursive: true });
  const pi = executable(join(second, "pi"));
  f.env.PATH = [first, second].join(delimiter);
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => ({ path: null, problem: null }),
    });
    assert.equal((await locator.resolve(executableSpec("pi")))?.path, pi);
  } finally {
    f.clean();
  }
});

test("every child environment uses the canonical snapshot even from a fresh base object", async () => {
  const f = fixture();
  const inherited = join(f.root, "inherited");
  const login = join(f.root, "login");
  f.env.PATH = inherited;
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => ({ path: login, problem: null }),
    });
    const snapshot = await locator.initialize();
    const child = locator.environment({
      ...f.env,
      PATH: join(f.root, "stale"),
      MC_CHILD_MARKER: "kept",
    });
    assert.equal(child.PATH, snapshot.path);
    assert.equal(child.MC_CHILD_MARKER, "kept");
  } finally {
    f.clean();
  }
});

test("prefixed and legacy absolute overrides win and keep one launch environment", async () => {
  const f = fixture();
  const missionCodex = executable(join(f.root, "mission", "codex"));
  const fleetCodex = executable(join(f.root, "fleet", "codex"));
  const rawWezterm = executable(join(f.root, "terminal", "wezterm"));
  Object.assign(f.env, {
    MISSION_CODEX_BIN: missionCodex,
    FLEET_CODEX_BIN: fleetCodex,
    WEZTERM_BIN: rawWezterm,
    WEZTERM_UNIX_SOCKET: "stale",
  });
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => ({ path: null, problem: "login shell failed" }),
    });
    const codex = await locator.resolve(executableSpec("codex"));
    const wezterm = await locator.resolve(executableSpec("wezterm"));
    assert.equal(codex?.path, missionCodex);
    assert.equal(codex?.source, "operator-override");
    assert.equal(codex?.sourceDetail, "MISSION_CODEX_BIN");
    assert.equal(codex?.env.PATH, locator.snapshot().path);
    assert.equal(wezterm?.path, rawWezterm);
    assert.equal(wezterm?.sourceDetail, "WEZTERM_BIN");
    assert.equal(wezterm?.env.WEZTERM_UNIX_SOCKET, undefined);
  } finally {
    f.clean();
  }
});

test("Droid resolves the installer location before PATH and honors its override", async () => {
  const f = fixture();
  try {
    const installed = executable(join(f.root, ".local", "bin", "droid"));
    const pathDir = join(f.root, "path");
    executable(join(pathDir, "droid"));
    f.env.PATH = pathDir;
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => ({ path: null, problem: null }),
    });
    const defaultDroid = await locator.resolveCommand("droid");
    assert.deepEqual(
      [defaultDroid?.id, defaultDroid?.path, defaultDroid?.source],
      ["droid", installed, "supported-location"],
    );
    const override = executable(join(f.root, "custom", "droid-wrapper"));
    f.env.MISSION_DROID_BIN = override;
    const selected = await locator.diagnostic("droid");
    assert.deepEqual(
      [selected.path, selected.source, selected.sourceDetail],
      [override, "operator-override", "MISSION_DROID_BIN"],
    );
  } finally {
    f.clean();
  }
});

test("agy resolves the installer location before PATH and honors MISSION_AGY_BIN", async () => {
  const f = fixture();
  try {
    const installed = executable(join(f.root, ".local", "bin", "agy"));
    const pathDir = join(f.root, "path");
    executable(join(pathDir, "agy"));
    f.env.PATH = pathDir;
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => ({ path: null, problem: null }),
    });
    const defaultAgy = await locator.resolveCommand("agy");
    assert.deepEqual(
      [defaultAgy?.id, defaultAgy?.path, defaultAgy?.source],
      ["agy", installed, "supported-location"],
    );
    assert.equal(executableSpec("agy").label, "Antigravity CLI");
    const override = executable(join(f.root, "custom", "agy-wrapper"));
    f.env.MISSION_AGY_BIN = override;
    const selected = await locator.diagnostic("agy");
    assert.deepEqual(
      [selected.path, selected.source, selected.sourceDetail],
      [override, "operator-override", "MISSION_AGY_BIN"],
    );
  } finally {
    f.clean();
  }
});

test("a relative per-tool override is rejected instead of depending on daemon cwd", async () => {
  const f = fixture();
  const pi = executable(join(f.root, "custom", "pi"));
  f.env.MISSION_PI_BIN = relative(process.cwd(), pi);
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => ({ path: null, problem: null }),
    });
    assert.equal(await locator.resolve(executableSpec("pi")), null);
  } finally {
    f.clean();
  }
});

test("custom per-user terminal app locations are supported without a filesystem scan", async () => {
  const f = fixture();
  const wezterm = executable(join(f.root, "Applications", "WezTerm.app", "Contents", "MacOS", "wezterm"));
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      platform: "darwin",
      probeLoginShell: async () => ({ path: null, problem: null }),
    });
    const resolved = await locator.resolve(executableSpec("wezterm"));
    assert.equal(resolved?.path, wezterm);
    assert.equal(resolved?.source, "supported-location");
  } finally {
    f.clean();
  }
});

test("dead login shells degrade to manager and OS defaults", async () => {
  const f = fixture();
  const asdf = join(f.root, "relocated-asdf");
  const pi = executable(join(asdf, "shims", "pi"));
  f.env.ASDF_DATA_DIR = asdf;
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => ({ path: null, problem: "login shell timed out" }),
    });
    const resolved = await locator.resolve(executableSpec("pi"));
    assert.equal(resolved?.path, pi);
    assert.equal(resolved?.source, "version-manager");
    assert.equal(locator.snapshot().loginShellProblem, "login shell timed out");
    assert.equal(locator.snapshot().path.includes("/usr/bin"), true);
  } finally {
    f.clean();
  }
});

test("a login-shell grandchild holding output cannot outlive the discovery deadline", async () => {
  const f = fixture();
  const shell = executable(f.env.SHELL!);
  writeFileSync(
    shell,
    [
      "#!/bin/sh",
      "/bin/sleep 30 &",
      "printf '__MISSION_PATH__/usr/bin__MISSION_PATH__'",
      "",
    ].join("\n"),
  );
  const started = Date.now();
  try {
    assert.deepEqual(await probeLoginShellPath(f.env, 100), {
      path: null,
      problem: "login shell timed out",
    });
    assert.ok(Date.now() - started < 2_000, "the inherited output pipe kept discovery alive");
  } finally {
    f.clean();
  }
});

test("a verbose login shell cannot block PATH discovery on stderr backpressure", async () => {
  const f = fixture();
  const shell = f.env.SHELL!;
  // Fill an undrained pipe before reporting PATH, without putting another Node
  // startup inside the discovery deadline when the test suite runs under load.
  writeFileSync(
    shell,
    [
      "#!/bin/sh",
      "/bin/dd if=/dev/zero bs=1048576 count=1 >&2 2>/dev/null || exit 1",
      "printf '__MISSION_PATH__/verbose/bin__MISSION_PATH__'",
      "",
    ].join("\n"),
  );
  chmodSync(shell, 0o755);
  try {
    // The budget is generous on purpose: what is under test is that a full stderr pipe
    // cannot deadlock the probe, which would outlast any timeout. Two seconds only
    // measured how fast a fresh Node process starts, and a loaded full suite missed it.
    assert.deepEqual(await probeLoginShellPath(f.env, 10_000), {
      path: "/verbose/bin",
      problem: null,
    });
  } finally {
    f.clean();
  }
});

test("a first miss refreshes immediately when the login shell exposes a new install", async () => {
  const f = fixture();
  const login = join(f.root, "login");
  const pi = executable(join(login, "pi"));
  let probes = 0;
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => {
        probes += 1;
        return probes === 1
          ? { path: null, problem: null }
          : { path: login, problem: null };
      },
    });
    assert.equal((await locator.resolve(executableSpec("pi")))?.path, pi);
    assert.equal(probes, 2);
  } finally {
    f.clean();
  }
});

test("negative caching is shared, expires, and explicit refresh sees an install", async () => {
  const f = fixture();
  const login = join(f.root, "login");
  let now = 1_000;
  let probes = 0;
  let shell: LoginShellResult = { path: null, problem: null };
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      now: () => now,
      probeLoginShell: async () => {
        probes += 1;
        return shell;
      },
    });
    assert.equal(await locator.resolve(executableSpec("pi")), null);
    assert.equal(await locator.resolve(executableSpec("pi")), null);
    assert.equal(probes, 2);

    const pi = executable(join(login, "pi"));
    shell = { path: login, problem: null };
    await locator.refresh({ force: true });
    assert.equal((await locator.resolve(executableSpec("pi")))?.path, pi);
    assert.equal(probes, 3);

    rmSync(pi);
    assert.equal(await locator.resolve(executableSpec("pi")), null);
    now += EXECUTABLE_REFRESH_COOLDOWN_MS + 1;
    assert.equal(await locator.resolve(executableSpec("pi")), null);
    assert.equal(probes, 4);
  } finally {
    f.clean();
  }
});

test("a forced refresh queues behind an in-flight ordinary refresh", async () => {
  const f = fixture();
  let now = 1_000;
  let probes = 0;
  let release = (_value: LoginShellResult): void => {};
  const ordinaryProbe = new Promise<LoginShellResult>((resolve) => { release = resolve; });
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      now: () => now,
      probeLoginShell: async () => {
        probes += 1;
        if (probes === 1) return { path: null, problem: null };
        if (probes === 2) return await ordinaryProbe;
        return { path: "/forced/bin", problem: null };
      },
    });
    await locator.initialize();
    now += EXECUTABLE_REFRESH_COOLDOWN_MS + 1;
    const ordinary = locator.refresh();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(probes, 2);
    const forced = locator.refresh({ force: true });
    release({ path: "/ordinary/bin", problem: null });
    await ordinary;
    const snapshot = await forced;
    assert.equal(probes, 3);
    assert.equal(snapshot.path.split(delimiter).includes("/forced/bin"), true);
  } finally {
    f.clean();
  }
});

test("concurrent forced refreshes coalesce into one bounded shell probe", async () => {
  const f = fixture();
  let release = (_value: LoginShellResult): void => {};
  let probes = 0;
  const pending = new Promise<LoginShellResult>((resolve) => { release = resolve; });
  try {
    const locator = new ExecutableLocator({
      env: f.env,
      executable: f.executable,
      probeLoginShell: async () => {
        probes += 1;
        return await pending;
      },
    });
    const reads = [locator.refresh({ force: true }), locator.refresh({ force: true })];
    release({ path: null, problem: null });
    await Promise.all(reads);
    assert.equal(probes, 1);
  } finally {
    f.clean();
  }
});

test("profiles resolves at macOS's own location and honours MISSION_PROFILES_BIN", async () => {
  const f = fixture();
  try {
    // Only `/usr/bin/profiles` answers, so a hit proves the supported candidate rather than
    // a PATH walk that happened to reach the same directory.
    const system = new ExecutableLocator({
      env: f.env,
      executable: (path) => path === "/usr/bin/profiles",
      platform: "darwin",
      probeLoginShell: async () => ({ path: null, problem: null }),
    });
    const resolved = await system.resolve(executableSpec("profiles"));
    assert.equal(resolved?.path, "/usr/bin/profiles");
    assert.equal(resolved?.source, "supported-location");

    const fake = executable(join(f.root, "fake", "profiles"));
    f.env.MISSION_PROFILES_BIN = fake;
    const overridden = new ExecutableLocator({
      env: f.env,
      executable: (path) => path === "/usr/bin/profiles" || f.executable(path),
      platform: "darwin",
      probeLoginShell: async () => ({ path: null, problem: null }),
    });
    const override = await overridden.resolve(executableSpec("profiles"));
    assert.equal(override?.path, fake);
    assert.equal(override?.source, "operator-override");
    assert.equal(override?.sourceDetail, "MISSION_PROFILES_BIN");
  } finally {
    f.clean();
  }
});

test("the bare `profiles` command detection runs resolves through the catalog entry", async () => {
  // Detection calls `run("profiles", ...)`, and `run` resolves a bare command name with
  // `resolveCommand`. This pins that the name reaches the catalog spec - its override and
  // its supported location - rather than an anonymous PATH lookup.
  const f = fixture();
  try {
    const systemOnly = new ExecutableLocator({
      env: f.env,
      executable: (path) => path === "/usr/bin/profiles",
      platform: "darwin",
      probeLoginShell: async () => ({ path: null, problem: null }),
    });
    const system = await systemOnly.resolveCommand("profiles");
    assert.equal(system?.id, "profiles");
    assert.equal(system?.path, "/usr/bin/profiles");
    assert.equal(system?.source, "supported-location");

    const fake = executable(join(f.root, "fake", "profiles"));
    f.env.MISSION_PROFILES_BIN = fake;
    const overridden = new ExecutableLocator({
      env: f.env,
      executable: (path) => path === "/usr/bin/profiles" || f.executable(path),
      platform: "darwin",
      probeLoginShell: async () => ({ path: null, problem: null }),
    });
    const override = await overridden.resolveCommand("profiles");
    assert.equal(override?.path, fake);
    assert.equal(override?.sourceDetail, "MISSION_PROFILES_BIN");
  } finally {
    f.clean();
  }
});
