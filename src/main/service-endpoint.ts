import { homedir } from "node:os";
import { installedEndpoint } from "../../scripts/launchd-service.mjs";

/**
 * Point the shell at an installed background service's port and state home.
 *
 * A service installed with a custom `MISSION_PORT` or state home keeps them in its plist across logins, but an
 * app opened from Finder has neither in its environment, so it would probe the default port and keep waiting
 * for a daemon that is already running. This runs as the shell's FIRST import, before `harness-runtime` reads
 * the environment into its constants, and fills only what the caller did not name. It never reads the
 * environment's own port when one is set, and does nothing without a registered service or in development.
 */
export function applyServiceEndpoint(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME ?? homedir()): void {
  if (env.MISSION_DEV_SERVER_URL) return;
  const endpoint = installedEndpoint(home);
  if (!endpoint) return;
  if (endpoint.port && !(env.MISSION_PORT ?? env.FLEET_PORT ?? env.HARNESS_PORT)) env.MISSION_PORT = endpoint.port;
  if (endpoint.stateDir && !(env.MISSION_HOME ?? env.FLEET_HOME ?? env.HARNESS_HOME)) env.MISSION_HOME = endpoint.stateDir;
}

applyServiceEndpoint();
