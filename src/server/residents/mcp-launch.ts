import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { WORK_UNIT_HEADER } from "@shared/work-unit.ts";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import { BASE_URL } from "@shared/harness-runtime.mjs";
import {
  RESIDENT_MCP_RESERVED_NAME,
  plaintextCredentialProblem,
  residentMcpSecretField,
  type ResidentMcpCredentialFile,
  type ResidentMcpCustomServer,
  type ResidentMcpLauncherDefinition,
} from "@shared/resident-mcp.ts";
import { residentFallbackWithholdsMcp, type ResidentMcpNativeSources, type ResidentProfileRevision } from "@shared/residents.ts";
import { STATE_DIR, residentMcpLauncherPath } from "../config.ts";
import type { ResidentMcpEntry, ResidentMcpLaunch } from "../harness/types.ts";
import { resolveMissionMcpRuntime } from "../mission-mcp.ts";
import type { GlobalMcpDefinition, GlobalMcpRead } from "./mcp-catalog.ts";
import {
  removeRunMcpSnapshot,
  residentRunIsOpen,
  returnMcpSnapshot,
  runMcpSecretValues,
  runMcpSnapshot,
  type ResidentMcpResolvedServer,
  type StoredMcpSnapshotServer,
} from "./mcp-store.ts";

// A resident run's MCP servers, from launch to the server process.
//
// 1. `resolveResidentMcpSet` resolves the run's effective set ONCE, at launch, keyed by
//    (source, name), refusing collisions and unrepresentable servers before any secret is
//    bound. The caller writes it as the run's snapshot.
// 2. `residentMcpLaunchForRun` turns the snapshot into `SdkLaunchOptions.residentMcp`, read at
//    every launch and resume. Native MCP configuration is never read again, unless the profile
//    imports all native sources: then the harness reads its own beside the snapshot.
// 3. Per process start, `forStart()` writes one owner-only credential file per launcher entry,
//    holding a single-use ticket bound to that run, that server and that start.
// 4. The scoped launcher reads its file, removes it, and redeems the ticket here
//    (`redeemResidentMcpTicket`) for that one server's definition and secrets.

/** How long a ticket may wait for its launcher: a start reads its configuration within seconds. */
export const RESIDENT_MCP_TICKET_TTL_MS = 30_000;

const RUN_ID = /^[a-zA-Z0-9-]+$/;

/** The run's private MCP directory: its credential files and, for Codex, its overlay home. */
export function residentMcpRunDir(runId: string): string {
  if (!RUN_ID.test(runId)) throw new Error("invalid resident run id");
  return join(residentMcpRoot(), runId);
}

function residentMcpRoot(): string {
  return join(realpathSync(STATE_DIR), "residents", "mcp");
}

// ---- 1. the effective set ----

export interface ResidentMcpResolveDeps {
  /** The harness's global servers as they are now: a launch copies what it reads. */
  globals(agent: ResidentProfileRevision["execution"]["agent"]): Promise<GlobalMcpRead>;
  custom(): ResidentMcpCustomServer[];
  customSecrets(serverId: string): ReadonlyMap<string, string>;
}

export type ResidentMcpResolution =
  | { ok: true; servers: ResidentMcpResolvedServer[] | null; returnServers?: ResidentMcpResolvedServer[] }
  | { ok: false; error: string };

export function residentNativeMcpProblem(settings: ResidentProfileRevision): string | null {
  if (settings.mcp.nativeSources !== "all") return null;
  const agent = settings.execution.agent;
  const capability = capabilitiesFor(agent).mcpSelection?.allNativeSources;
  if (!capability) return `${AGENT_IDENTITY[agent].label} cannot start a resident on all of its native MCP sources`;
  return null;
}

/**
 * A global server as a launch snapshots it. Its whole definition is private, so it starts through
 * the scoped launcher - except a remote server the harness may hold a login for, which only the
 * harness's own transport can present. That one has nothing private to carry but its URL, and is
 * handed to the harness as configured; `strictMcpConfig` still pins the set. It keeps
 * `launcher: true`, so a reader that predates `harnessLogin` starts it through the launcher.
 */
function resolvedGlobal(definition: GlobalMcpDefinition): ResidentMcpResolvedServer {
  return {
    source: "global",
    name: definition.summary.name,
    transport: definition.transport!,
    launcher: true,
    ...(definition.harnessLogin ? { harnessLogin: true as const } : {}),
    options: definition.options,
    secrets: definition.secrets,
  };
}

function resolvedCustom(server: ResidentMcpCustomServer, secrets: ReadonlyMap<string, string>): ResidentMcpResolvedServer | string {
  const bound = new Map<string, string>();
  const need = (field: string, label: string): string | null => {
    const value = secrets.get(field);
    if (value === undefined) return `the custom MCP server ${server.name} has no value for its secret ${label}`;
    bound.set(field, value);
    return null;
  };
  if (server.transport.type === "stdio") {
    const env: Record<string, string> = {};
    const secretEnv: string[] = [];
    for (const row of server.transport.env) {
      if (!row.secret) env[row.name] = row.value;
      else {
        const missing = need(residentMcpSecretField("env", row.name), row.name);
        if (missing) return missing;
        secretEnv.push(row.name);
      }
    }
    return {
      source: "custom",
      customId: server.id,
      name: server.name,
      transport: { type: "stdio", command: server.transport.command, args: [...server.transport.args], env, secretEnv, cwd: null },
      launcher: secretEnv.length > 0,
      options: {},
      secrets: bound,
    };
  }
  const headers: Record<string, string> = {};
  const secretHeaders: string[] = [];
  for (const row of server.transport.headers) {
    if (!row.secret) headers[row.name] = row.value;
    else {
      const missing = need(residentMcpSecretField("header", row.name), row.name);
      if (missing) return missing;
      secretHeaders.push(row.name);
    }
  }
  for (const name of server.transport.query) {
    const missing = need(residentMcpSecretField("query", name), `query parameter ${name}`);
    if (missing) return missing;
  }
  if (secretHeaders.length > 0 || server.transport.query.length > 0) {
    const plaintext = plaintextCredentialProblem(new URL(server.transport.url));
    if (plaintext) return `the custom MCP server ${server.name} cannot be used: ${plaintext}`;
  }
  return {
    source: "custom",
    customId: server.id,
    name: server.name,
    transport: { type: "http", url: server.transport.url, headers, secretHeaders, secretQuery: [...server.transport.query] },
    launcher: secretHeaders.length > 0 || server.transport.query.length > 0,
    options: {},
    secrets: bound,
  };
}

/**
 * Resolve a launch's effective MCP set from the revision it pins, once.
 *
 * - With inherit on, every global server the harness enables at launch; a selected global server
 *   that is also inherited appears once.
 * - Each selected global server, and each selected custom server that applies to the harness.
 * - A custom server named like any global server of the harness refuses the launch, even when
 *   the global server appeared after the profile was saved. Nothing is renamed.
 * - A server residents cannot represent refuses the launch with its reason.
 *
 * Every check runs before a secret is bound, so each secret belongs to its (source, name).
 * Null when the harness has no measured control, which keeps its native MCP behaviour.
 *
 * A profile that imports all native sources snapshots only its custom servers: the harness loads
 * its global servers itself, so inheritance and a selected global server add nothing, and a
 * global server residents could not carry no longer refuses the launch. The name check against
 * the global servers still runs, because both would load under the same name.
 */
export async function resolveResidentMcpSet(
  settings: ResidentProfileRevision,
  deps: ResidentMcpResolveDeps,
): Promise<ResidentMcpResolution> {
  const agent = settings.execution.agent;
  const label = AGENT_IDENTITY[agent].label;
  const control = capabilitiesFor(agent).mcpSelection;
  const importsAll = settings.mcp.nativeSources === "all";
  const nativeProblem = residentNativeMcpProblem(settings);
  if (nativeProblem) return { ok: false, error: nativeProblem };
  if (control === null) {
    return settings.mcp.selected.length > 0 || !settings.mcp.inheritDefaults
      ? { ok: false, error: `${label} cannot pin a resident's MCP servers, so this profile's MCP selection cannot launch` }
      : { ok: true, servers: null };
  }
  const inheritDefaults = settings.mcp.inheritDefaults && !importsAll;
  const selected = importsAll ? settings.mcp.selected.filter((ref) => ref.source === "custom") : settings.mcp.selected;
  let globals: GlobalMcpRead | null = null;
  // Codex native launches check custom names against the app-server's active layers in
  // the real workspace. Reading the pinned catalog here would repeat the OAuth lookup and
  // would miss project and managed collisions.
  const checksNativeLayers = importsAll && control.allNativeSources?.mechanism === "codex-native-home";
  if (inheritDefaults || (selected.length > 0 && !checksNativeLayers)) {
    globals = await deps.globals(agent);
    if (globals.problem) return { ok: false, error: `could not read ${label}'s global MCP servers: ${globals.problem}` };
  }
  const globalByName = new Map((globals?.servers ?? []).map((server) => [server.summary.name, server]));
  const chosen = new Map<string, ResidentMcpResolvedServer>();
  const takeGlobal = (definition: GlobalMcpDefinition, how: string): string | null => {
    if (definition.summary.unavailable || !definition.transport) {
      return `${label}'s global MCP server ${definition.summary.name} is ${how} but residents cannot use it: ${definition.summary.unavailable ?? "its definition could not be read"}`;
    }
    chosen.set(`global:${definition.summary.name}`, resolvedGlobal(definition));
    return null;
  };
  if (inheritDefaults) {
    for (const definition of globals!.servers) {
      if (!definition.summary.enabled) continue;
      const problem = takeGlobal(definition, "inherited");
      if (problem) return { ok: false, error: problem };
    }
  }
  const custom = selected.some((ref) => ref.source === "custom") ? deps.custom() : [];
  for (const ref of selected) {
    if (ref.source === "global") {
      if (ref.agent !== agent) {
        return { ok: false, error: `the selected MCP server ${ref.name} belongs to ${AGENT_IDENTITY[ref.agent].label}, not ${label}` };
      }
      // Inherited and selected is one server.
      if (chosen.has(`global:${ref.name}`)) continue;
      const definition = globalByName.get(ref.name);
      if (!definition) return { ok: false, error: `${label} no longer has a global MCP server named ${ref.name}` };
      const problem = takeGlobal(definition, "selected");
      if (problem) return { ok: false, error: problem };
      continue;
    }
    const server = custom.find((candidate) => candidate.id === ref.id);
    if (!server) return { ok: false, error: "a selected custom MCP server no longer exists" };
    if (!server.harnesses.includes(agent)) {
      return { ok: false, error: `the custom MCP server ${server.name} does not apply to ${label}` };
    }
    if ([...globalByName.keys()].some((name) => name.toLowerCase() === server.name.toLowerCase())) {
      return {
        ok: false,
        error: `the custom MCP server ${server.name} has the same name as ${label}'s global server; rename one of them`,
      };
    }
    const resolved = resolvedCustom(server, deps.customSecrets(server.id));
    if (typeof resolved === "string") return { ok: false, error: resolved };
    // Native Codex carries its additions in argv. Keep custom definitions behind the
    // launcher so a profile can use the full supported argument and field sizes.
    if (checksNativeLayers) resolved.launcher = true;
    chosen.set(`custom:${server.name}`, resolved);
  }
  const names = new Set<string>();
  for (const server of chosen.values()) {
    const key = server.name.toLowerCase();
    if (names.has(key)) return { ok: false, error: `two MCP servers are named ${server.name}; rename one of them` };
    names.add(key);
  }
  return { ok: true, servers: [...chosen.values()] };
}

/** Pinned moves carry the primary's snapshot. All-native moves carry only the
 * custom snapshot, beside the destination's own native configuration. */
export async function resolveMoveMcp(
  primary: ResidentProfileRevision,
  target: ResidentProfileRevision,
  deps: ResidentMcpResolveDeps,
  sourceId?: string,
): Promise<ResidentMcpResolution> {
  const agent = target.execution.agent;
  const label = AGENT_IDENTITY[agent].label;
  const fail = (error: string): ResidentMcpResolution => ({ ok: false, error: `Cannot move to ${label}: ${error}` });
  const control = capabilitiesFor(agent).mcpSelection;
  // A system fallback without a per-call gate must never receive connector
  // entries. Only the original primary harness can use this pinned set.
  const restricted = residentFallbackWithholdsMcp(primary);
  const importsAll = primary.mcp.nativeSources === "all";
  const withholding = restricted && agent !== primary.execution.agent;
  if (withholding && (target.mcp.nativeSources !== "pinned" || target.mcp.inheritDefaults || target.mcp.selected.length)) {
    return fail("this system resident's fallback requires a Mission-only MCP set.");
  }
  if (!withholding && target.mcp.nativeSources !== primary.mcp.nativeSources) return fail("the destination's MCP source mode differs from the pinned profile.");
  const nativeProblem = residentNativeMcpProblem(target);
  if (nativeProblem) return fail(nativeProblem);
  if (!control) return fail("this harness cannot isolate a pinned resident MCP set.");
  // Even on a direct fallback, resolve the primary's custom additions for return.
  // Never read the fallback's native catalog or put those additions in its active set.
  const resolved = sourceId ? null : await resolveResidentMcpSet(importsAll && !restricted ? target : primary, deps);
  if (resolved && !resolved.ok) return resolved;
  const returning = restricted && agent === primary.execution.agent;
  const destination = restricted ? primary.execution.agent : agent;
  const snapshot = !sourceId ? resolved?.servers : returning ? returnMcpSnapshot(sourceId)
    : runMcpSnapshot(sourceId)?.map(server => ({
      ...server, secrets: runMcpSecretValues(sourceId, server.source, server.name),
    }));
  // Older connector-free fallbacks have only the active, empty snapshot.
  if (!snapshot && !importsAll && sourceId && returning && !primary.mcp.inheritDefaults && !primary.mcp.selected.length
    && runMcpSnapshot(sourceId)?.length === 0) return { ok: true, servers: [] };
  if (!snapshot) return fail(`missing ${importsAll ? "custom" : "pinned"} MCP snapshot. Review the connector settings and relaunch the resident.`);
  if (importsAll && snapshot.some(server => server.source !== "custom")) {
    return fail("the all-native MCP snapshot contains a global server. Relaunch the resident to rebuild its custom MCP snapshot.");
  }
  const servers: ResidentMcpResolvedServer[] = [];
  const custom = snapshot.some(server => server.source === "custom") ? deps.custom() : [];
  for (const server of snapshot) {
    const { name, transport, options, secrets } = server;
    if (name.toLowerCase() === RESIDENT_MCP_RESERVED_NAME) return fail("Rename the server that conflicts with Mission Control.");
    if (server.harnessLogin) return fail(`${name} needs its original harness login. Configure a scoped custom server instead.`);
    if (transport.type === "redacted") return fail(`${name} was redacted. Restore its credentials and relaunch.`);
    if (!restricted && Object.keys(options).length) return fail(`${name} uses harness-specific MCP options or tool filters. Configure a portable definition.`);
    if (server.source === "custom" && !primary.mcp.selected.some(ref => ref.source === "custom"
      && custom.some(entry => entry.id === ref.id && entry.harnesses.includes(destination)
        && (server.customId === undefined ? entry.name === name : entry.id === server.customId)))) {
      return fail(`Authorize the custom MCP server ${name} for ${AGENT_IDENTITY[destination].label} before relaunching.`);
    }
    const missing = (kind: "env" | "header" | "query", names: string[]) =>
      names.some(key => !secrets.has(residentMcpSecretField(kind, key)));
    if (transport.type === "stdio" ? missing("env", transport.secretEnv)
      : missing("header", transport.secretHeaders) || missing("query", transport.secretQuery)) {
      return fail(`Restore the missing secrets for ${name} and relaunch.`);
    }
    // The scoped bridge supports stdio, HTTP and SSE even on stdio-only clients.
    servers.push({ ...server, transport, secrets, launcher: true });
  }
  // A native Claude launch checks custom names against the current global catalog.
  // Native Codex checks against its active configuration layers in the driver.
  if (importsAll && !withholding && sourceId && servers.length > 0 && control.allNativeSources?.mechanism !== "codex-native-home") {
    const globals = await deps.globals(agent);
    if (globals.problem) return fail(`could not read ${label}'s global MCP servers: ${globals.problem}`);
    const names = new Set(globals.servers.map(server => server.summary.name.toLowerCase()));
    const collision = servers.find(server => names.has(server.name.toLowerCase()));
    if (collision) return fail(`the custom MCP server ${collision.name} has the same name as ${label}'s global server. Rename one of them and relaunch.`);
  }
  return withholding ? { ok: true, servers: [], returnServers: servers } : { ok: true, servers };
}

// ---- 2 and 3. per-start entries and their tickets ----

interface Grant {
  runId: string;
  source: StoredMcpSnapshotServer["source"];
  server: string;
  startId: string;
  expiresAt: number;
  path: string;
}

/** Live tickets, by their hash. In memory on purpose: a daemon restart voids every ticket. */
const grants = new Map<string, Grant>();

function ticketKey(ticket: string): string {
  return createHash("sha256").update(ticket).digest("hex");
}

function forget(key: string): void {
  const grant = grants.get(key);
  if (!grant) return;
  grants.delete(key);
  rmSync(grant.path, { force: true });
}

/**
 * Write one launcher entry's credential file: owner-only, created exclusively, holding a
 * single-use ticket bound to this run, this server and this start, and its expiry. Removed by
 * the launcher when read, and by the daemon once the ticket expires unredeemed.
 */
function issueCredential(runId: string, server: StoredMcpSnapshotServer, startId: string, path: string, now = Date.now()): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const ticket = randomBytes(32).toString("base64url");
  const expiresAt = now + RESIDENT_MCP_TICKET_TTL_MS;
  const file: ResidentMcpCredentialFile = { ticket, expiresAt, redeemUrl: `${BASE_URL}/api/residents/mcp/redeem` };
  writeFileSync(path, JSON.stringify(file), { mode: 0o600, flag: "wx" });
  const key = ticketKey(ticket);
  grants.set(key, { runId, source: server.source, server: server.name, startId, expiresAt, path });
  setTimeout(() => forget(key), RESIDENT_MCP_TICKET_TTL_MS + 1_000).unref();
  return key;
}

/** Stands in for a credential in a preview: a path no file is ever written to. */
const UNISSUED_CREDENTIAL = "unissued";

/**
 * Runtime flags every scoped launcher starts with, ahead of its script.
 *
 * `--use-system-ca` adds the operating system's certificate store to the roots an HTTP or SSE
 * bridge verifies a remote server against. The launcher runs with only its runtime's
 * environment, and a daemon started from the Finder imports only `PATH` from the login shell, so
 * an operator's `NODE_EXTRA_CA_CERTS` never reaches it. Behind a TLS-inspecting proxy the
 * certificate every remote server presents is signed by a root that lives in the system store
 * and nowhere in Node's bundled set, and without this every request fails with
 * `SELF_SIGNED_CERT_IN_CHAIN`. A startup flag rather than `tls.setDefaultCACertificates`, which
 * only Node 24.5 and later have: `engines` admits every Node 24, and so does Electron's node
 * mode. Verification is never relaxed; any `NODE_EXTRA_CA_CERTS` that does arrive still applies.
 */
export const RESIDENT_MCP_LAUNCHER_RUNTIME_FLAGS: readonly string[] = ["--use-system-ca"];

/** Only launcher entries need a credential reference. */
function entryFor(runId: string, server: StoredMcpSnapshotServer, credentialPath: () => string): ResidentMcpEntry {
  const { name, options, transport } = server;
  // A redacted definition renders as a launcher entry, whose redemption refuses it.
  if ((server.harnessLogin === true || !server.launcher) && transport.type !== "redacted") {
    if (transport.type === "stdio") {
      return { name, options, shape: "stdio", command: transport.command, args: [...transport.args], env: { ...transport.env } };
    }
    return { name, options, shape: "http", transport: transport.type, url: transport.url, headers: { ...transport.headers } };
  }
  const runtime = resolveMissionMcpRuntime();
  return {
    name,
    options,
    shape: "launcher",
    command: runtime.command,
    args: [
      ...RESIDENT_MCP_LAUNCHER_RUNTIME_FLAGS,
      residentMcpLauncherPath(),
      "--run", runId,
      "--server", name,
      "--credential", credentialPath(),
    ],
    // Only what the runtime itself needs (Electron's node mode); never the daemon's environment.
    env: Object.fromEntries(Object.entries(runtime.env).filter((pair): pair is [string, string] => pair[1] !== undefined)),
  };
}

/**
 * The run's `SdkLaunchOptions.residentMcp`, from its snapshot alone, or null for a run without
 * one (launched before snapshots existed, or on a harness with no measured control).
 * `nativeSources` is the run's pinned revision's, so a resume keeps the choice it launched with.
 */
export function residentMcpLaunchForRun(runId: string, nativeSources: ResidentMcpNativeSources = "pinned", disableClaudeAiConnectors = false): ResidentMcpLaunch | null {
  if (!runId) return null;
  const snapshot = runMcpSnapshot(runId);
  if (!snapshot) return null;
  const prepareStart = (): ReturnType<ResidentMcpLaunch["prepareStart"]> => {
    const startId = randomUUID();
    const pending: Array<{ server: StoredMcpSnapshotServer; path: string }> = [];
    const entries = snapshot.map((server) => entryFor(runId, server, () => {
      const path = join(residentMcpRunDir(runId), "credentials", `${randomBytes(12).toString("hex")}.json`);
      pending.push({ server, path });
      return path;
    }));
    const keys: string[] = [];
    const revoke = () => {
      for (const key of keys) forget(key);
    };
    let issued = false;
    return { entries, revoke, issue: () => {
      if (issued) throw new Error("Resident MCP credentials were already issued for this start");
      issued = true;
      try {
        for (const { server, path } of pending) keys.push(issueCredential(runId, server, startId, path));
      } catch (error) {
        revoke();
        throw error;
      }
    } };
  };
  return {
    nativeSources,
    disableClaudeAiConnectors,
    names: snapshot.map((server) => server.name),
    privateDir: residentMcpRunDir(runId),
    forStart: () => {
      const start = prepareStart();
      start.issue();
      return start.entries;
    },
    prepareStart,
    preview: () => snapshot.map((server) => entryFor(runId, server, () => UNISSUED_CREDENTIAL)),
  };
}

// ---- 4. redemption ----

export type ResidentMcpRedemption =
  | { ok: true; definition: ResidentMcpLauncherDefinition }
  | { ok: false; status: 403 | 409; error: string };

/**
 * Trade a ticket for its one server's definition and secrets. Spent on first presentation,
 * whatever the outcome, so a ticket is never usable twice. A missing, spent or expired ticket, or
 * one presented for another run or server, gets nothing, and the launcher starts nothing.
 */
export function redeemResidentMcpTicket(
  input: { ticket: string; runId: string; server: string },
  now = Date.now(),
): ResidentMcpRedemption {
  const key = ticketKey(input.ticket);
  const grant = grants.get(key);
  if (!grant) return { ok: false, status: 403, error: "this launch ticket is unknown or already spent" };
  forget(key);
  if (grant.expiresAt <= now) return { ok: false, status: 403, error: "this launch ticket has expired" };
  if (grant.runId !== input.runId || grant.server !== input.server) {
    return { ok: false, status: 403, error: "this launch ticket belongs to another server" };
  }
  if (!residentRunIsOpen(grant.runId)) return { ok: false, status: 409, error: "this resident run has ended" };
  const server = runMcpSnapshot(grant.runId)?.find((row) => row.source === grant.source && row.name === grant.server);
  if (!server) return { ok: false, status: 409, error: "this server is not in the run's snapshot" };
  const secrets = runMcpSecretValues(grant.runId, grant.source, grant.server);
  const secret = (kind: "env" | "header" | "query", name: string): string | null =>
    secrets.get(residentMcpSecretField(kind, name)) ?? null;
  const lost = (name: string): ResidentMcpRedemption => ({
    ok: false,
    status: 409,
    error: `the snapshot no longer holds the secret ${name}; launch the resident again`,
  });
  const { transport } = server;
  if (transport.type === "redacted") {
    return {
      ok: false,
      status: 409,
      error: "this server's definition was not kept when the database was restored from a backup; launch the resident again",
    };
  }
  if (transport.type === "stdio") {
    const env = { ...transport.env };
    for (const name of transport.secretEnv) {
      const value = secret("env", name);
      if (value === null) return lost(name);
      env[name] = value;
    }
    return { ok: true, definition: { transport: "stdio", command: transport.command, args: [...transport.args], env, cwd: transport.cwd } };
  }
  const headers = { ...transport.headers };
  for (const name of transport.secretHeaders) {
    const value = secret("header", name);
    if (value === null) return lost(name);
    headers[name] = value;
  }
  // A run launched before the catalog learned the work unit reference may hold it expanded to
  // an empty `x-work-unit-id`, and would send that on every call. Left out here, whenever a
  // start or resume redeems the server, so such a run stops sending it from its next start with
  // no new snapshot; the stored copy is not rewritten. An empty value carries nothing whoever
  // wrote it. A non-empty one - only an operator's own literal or default can have produced it -
  // is sent as stored, like any configured header.
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === WORK_UNIT_HEADER && headers[name] === "") delete headers[name];
  }
  const url = new URL(transport.url);
  for (const name of transport.secretQuery) {
    const value = secret("query", name);
    if (value === null) return lost(name);
    url.searchParams.append(name, value);
  }
  return { ok: true, definition: { transport: transport.type, url: url.toString(), headers } };
}

// ---- cleanup ----

/**
 * Remove every credential file this process holds no ticket for. Tickets live in memory, so a
 * file a previous process wrote is unredeemable. Called at startup; a ticket this daemon has
 * already issued - a restored resident starting first - is kept, whatever the order.
 */
export function sweepResidentMcpCredentials(): void {
  const root = residentMcpRoot();
  if (!existsSync(root)) return;
  const live = new Set([...grants.values()].map((grant) => grant.path));
  for (const runId of readdirSync(root)) {
    if (!RUN_ID.test(runId)) continue;
    const dir = join(root, runId, "credentials");
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (!live.has(path)) rmSync(path, { recursive: true, force: true });
    }
  }
}

/** Drop a finished run's snapshot, tickets, credential files and overlay. */
export function removeResidentMcpRunState(runId: string): void {
  for (const [key, grant] of grants) if (grant.runId === runId) forget(key);
  removeRunMcpSnapshot(runId);
  rmSync(residentMcpRunDir(runId), { recursive: true, force: true });
}

/**
 * The runs whose MCP state may be removed: finished, and no longer running anything. Includes
 * directories left by a run that ended during a crash.
 */
export function residentMcpStateToRemove(snapshotRuns: readonly string[]): string[] {
  const candidates = new Set(snapshotRuns);
  const root = residentMcpRoot();
  if (existsSync(root)) {
    for (const runId of readdirSync(root)) if (RUN_ID.test(runId)) candidates.add(runId);
  }
  return [...candidates].filter((runId) => !residentRunIsOpen(runId));
}
