import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { AgentEnvironmentConfigSchema } from "@shared/protocol.ts";
import type { WorktreeClaimVariableView } from "@shared/worktrees.ts";
import { readToken } from "../shared/harness-runtime.mjs";
import { getAppConfig, setAppConfig } from "./db.ts";
import { probeLoginShellPath } from "./executables/locator.ts";
import { resolveNamedVariable, type NamedAgentEnvironment } from "./executables/named-variable.ts";
import { rememberTerminalLaunchWarning } from "./terminal-launch-warnings.ts";

const LOGIN_SHELL_RETRY_DELAY_MS = 250;

// One saved selection, at most 32 values, scoped to the daemon process and login shell.
let shellCache: {
  key: string;
  values: Record<string, string>;
  nextRead: number;
  lastSuccess: Record<string, number>;
} | undefined;

function configuredNames(): string[] {
  const entry = APP_CONFIG_ENTRIES.agentEnvironment;
  const config = entry.schema.safeParse(getAppConfig(entry));
  return config.success ? config.data.names : [];
}

/** Read the saved agent environment variable names configured for launched sessions. */
export function configuredAgentEnvNames(): string[] {
  return configuredNames();
}

// The ordered names identify the saved selection across daemon restarts and settings restores.
function selection(names: string[]) {
  return { names, revision: createHash("sha256").update(JSON.stringify(names)).digest("hex") };
}

export function saveAgentEnvironment(names: string[], expectedRevision?: string) {
  if (expectedRevision !== undefined) {
    const current = selection(configuredNames());
    if (current.revision !== expectedRevision) return { ok: false, selection: current };
  }
  const config = AgentEnvironmentConfigSchema.parse({ names });
  setAppConfig(APP_CONFIG_ENTRIES.agentEnvironment, config);
  if (shellCache?.key !== shellCacheKey(config.names)) shellCache = undefined;
  return { ok: true, selection: selection(config.names) };
}

function shellCacheKey(names: string[]): string {
  return JSON.stringify([process.env.SHELL, names]);
}

async function readLoginShellVariables(env: NodeJS.ProcessEnv, names: string[]): Promise<Record<string, string> | undefined> {
  const attempts = 2;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const shell = await probeLoginShellPath(env, undefined, names);
    if (shell.variables) return shell.variables;
    const reason = shell.problem ?? "login shell failed";
    const detail = shell.failureDetail ? ` (${shell.failureDetail})` : "";
    console.warn(`[agent-environment] Login shell read attempt ${attempt}/${attempts}: ${reason}${detail}`);
    if (attempt < attempts) await delay(LOGIN_SHELL_RETRY_DELAY_MS);
  }
  return undefined;
}

/** Read afresh and use the last successful values only if both attempts fail. */
async function resolveEnvironment(names: string[]) {
  const key = shellCacheKey(names);
  if (shellCache?.key !== key) shellCache = { key, values: {}, nextRead: 0, lastSuccess: {} };
  const cache = shellCache;
  const read = ++cache.nextRead;
  const daemonEnv = { ...process.env };
  const absent = new Set(names.filter((name) => !daemonEnv[name]));
  const shell = absent.size ? await readLoginShellVariables(daemonEnv, [...absent]) : {};
  const sources = { daemonEnv, loginShell: shell ?? cache.values, daemonToken: readToken() };
  const variables: WorktreeClaimVariableView[] = [];
  const extraEnv: Record<string, string> = {};
  const missing: string[] = [];
  const unread: string[] = [];
  for (const name of names) {
    const resolved = resolveNamedVariable(name, sources);
    variables.push({ name, present: !!resolved, source: resolved?.source ?? null });
    if (resolved) extraEnv[name] = resolved.value;
    else if (!shell && absent.has(name)) unread.push(name);
    else missing.push(name);

    // A successful probe can refresh only the names it checked. Compare reads per name
    // so overlapping probes cannot overwrite newer values or revive a confirmed unset.
    if (shell && absent.has(name) && read > (cache.lastSuccess[name] ?? 0)) {
      cache.lastSuccess[name] = read;
      if (resolved) cache.values[name] = resolved.value;
      else delete cache.values[name];
    }
  }
  return { variables, extraEnv, missing, unread };
}

/**
 * What a launched agent will be given for `name`, when it is a saved agent environment name:
 * resolved exactly as a launch resolves it (the daemon's value, else the login shell's), but read
 * on its own so it neither consults nor replaces the launch cache. `saved: false` when the name
 * is not part of the selection, `unread` when the login shell could not be read.
 */
export async function savedAgentVariable(
  name: string,
): Promise<{ saved: false } | { saved: true; value: string | null; unread?: true }> {
  if (!configuredNames().includes(name)) return { saved: false };
  const daemonEnv = { ...process.env };
  const loginShell = daemonEnv[name] ? {} : await readLoginShellVariables(daemonEnv, [name]);
  if (!loginShell) return { saved: true, value: null, unread: true };
  const resolved = resolveNamedVariable(name, { daemonEnv, loginShell, daemonToken: readToken() });
  return { saved: true, value: resolved?.value ?? null };
}

export async function agentEnvironmentPresence(saved = selection(configuredNames())) {
  const { variables } = await resolveEnvironment(saved.names);
  const current = selection(configuredNames());
  return current.revision === saved.revision ? { ...saved, variables } : { ...current, variables: null };
}

export async function launchAgentEnvironment(resident = false): Promise<NamedAgentEnvironment | undefined> {
  if (resident) return undefined;
  const { variables, extraEnv, missing, unread } = await resolveEnvironment(configuredNames());
  return variables.length ? { extraEnv, missing, ...(unread.length ? { unread } : {}) } : undefined;
}

export async function terminalLaunchEnvironment(launchHome: string, resident: boolean) {
  const named = await launchAgentEnvironment(resident);
  if (named && (named.missing.length || named.unread?.length)) {
    try { rememberTerminalLaunchWarning(launchHome, named.missing, named.unread); }
    catch { console.warn("[agent-environment] Could not persist the terminal launch warning for rediscovery"); }
  }
  return named;
}
