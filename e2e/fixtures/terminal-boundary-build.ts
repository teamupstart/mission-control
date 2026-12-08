import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Build the production daemon entry with only OS/terminal boundaries scripted. */
export async function buildTerminalBoundaryDaemon(root: string, id: string, wezterm = false, mixedEpisodeAdmission = false): Promise<string> {
  // Same depth as index.mjs: runtime assets resolve relative to the daemon bundle.
  const outfile = join(root, "dist/server", `e2e-terminal-${id}.mjs`);
  const fixture = join(root, "e2e/fixtures/terminal-boundary.ts");
  await build({
    absWorkingDir: root, entryPoints: ["src/server/index.ts"], outfile,
    bundle: true, platform: "node", format: "esm", target: "node22",
    mainFields: ["module", "main"], alias: { "@shared": "./src/shared" },
    banner: { js: "import{createRequire as __mcCreateRequire}from'node:module';const require=__mcCreateRequire(import.meta.url);" },
    plugins: [{ name: "terminal-boundary", setup(plugin) {
      // The retry test disables the background timer in its restarted fixture daemon.
      // Explicit requests still use the production TaskManager and departure checks.
      plugin.onLoad({ filter: /src\/server\/index\.ts$/ }, args => ({
        loader: "ts", contents: readFileSync(args.path, "utf8") +
          '\nif (process.env.MC_E2E_MANUAL_CLOSURE_SWEEP === "1") tasks.stopMissionSessionClosures();\n',
      }));
      if (mixedEpisodeAdmission) {
        // Only this fixture bundle has a capable checkout. Production has no opt-in switch.
        plugin.onLoad({ filter: /worktrees\/episode-admission\.ts$/ }, () => ({
          loader: "js", contents: 'export const supportsGuardedEpisodeReturn = ref => ref.role === "primary" || process.env.MC_E2E_ADMIT_SECONDARY_CHECKOUT === "1";',
        }));
        // The isolated test reader for recovery capture: it grants read access to exactly the
        // requested checkout generation. Production has no detached-volume reader yet. While
        // `hold-recovery-read` exists in MISSION_HOME the grant waits, so a spec can watch a
        // diff stay pending and then let capture proceed.
        plugin.onLoad({ filter: /recovery\/read-access\.ts$/ }, () => ({
          loader: "js", contents: [
            'import { existsSync } from "node:fs";',
            'import { join } from "node:path";',
            'const held = () => !!process.env.MISSION_HOME && existsSync(join(process.env.MISSION_HOME, "hold-recovery-read"));',
            "export const openRecoveryReadAccess = async r => {",
            "  while (held()) await new Promise(resolve => setTimeout(resolve, 100));",
            "  return { ok: true, path: r.volume, volume: r.volume, generation: r.generation, valid: () => true, release: () => {} };",
            "};",
          ].join("\n"),
        }));
      }
      plugin.onResolve({ filter: /\/(processes|proc-cwd)\.ts$/ }, (args) =>
        ["src/server/discovery/correlate.ts", "src/server/managed-episodes.ts", "src/server/dispatcher.ts", "src/server/terminal/launch-process.ts", "src/server/session-transfers/coordinator.ts"].some((path) => args.importer === join(root, path)) ? { path: fixture } : undefined,
      );
      plugin.onResolve({ filter: /^\.\/ghostty\.ts$/ }, (args) =>
        args.importer === join(root, "src/server/terminal/registry.ts") ? { path: fixture } : undefined,
      );
      plugin.onResolve({ filter: /^\.\/wezterm\.ts$/ }, (args) =>
        args.importer === join(root, "src/server/terminal/registry.ts") && wezterm
          ? { path: join(root, "e2e/fixtures/wezterm-boundary.ts") } : undefined,
      );
      plugin.onLoad({ filter: /src\/server\/terminal\/registry\.ts$/ }, (args) => ({
        loader: "ts",
        contents: `import { installTerminalBoundary } from ${JSON.stringify(fixture)};\n` +
          readFileSync(args.path, "utf8") + "\ninstallTerminalBoundary(defaultTerminalDeps);\n",
      }));
    } }],
  });
  return outfile;
}
