import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { HARNESS_CAPABILITIES } from "@shared/harness-capabilities.ts";
import type { SessionSkillsSpec } from "@shared/harness-capabilities.ts";
import { stateDir } from "@shared/harness-runtime.mjs";
import type { SkillsDeliveryConfig } from "./config.ts";
import { SKILL_DIR_PREFIXES, missionSkillDirName, skillIdFromDirName } from "@shared/skills.ts";
import type { AgentType, Session } from "@shared/types.ts";
import { readCatalog, skillSourceDir, type Catalog } from "./catalog.ts";
import { desiredSkillIds, skillsDirFor } from "./reconcile.ts";

// The session skill bundle: one private folder per Mission Control session, holding COPIES of
// the enabled catalog skills in the layout its harness reads (`SessionSkillsSpec.layout`).
//
//   <state>/session-skills/<key>/manifest.json
//   <state>/session-skills/<key>/<layout.root>/<layout.skills>/mission-<id>/
//
// Copies rather than links, so nothing a session does inside its folder can reach the catalog,
// and the folder a launch names (`--add-dir`, an SDK option) holds nothing else. Under the
// daemon's state home, so a `MISSION_HOME` daemon - every test and e2e daemon - keeps its own.
//
// The key is the session id for an embedded session, whose id is minted before its driver
// starts. A terminal agent's session id is only known once discovery sees it, after the spawn
// that had to carry the folder, so a terminal bundle is keyed by a launch id and owned by the
// launch's private state home instead (see `SessionBundleOwner`).
//
// Nothing here reads a feature flag: the flag and the capability slot are `delivery.ts`'s
// predicates, and this module only does what they decide.

/** Who keeps a bundle alive. Anything not alive is removed by the sweep. */
export type SessionBundleOwner =
  /**
   * A terminal launch's private state home - the disposable home or managed-resume lease its
   * wrapper runs from. The wrapper removes it only after its agent has exited, so the bundle
   * lives exactly as long as the agent that was launched with it, across daemon restarts. The
   * same rule `terminal-launch-work-units.ts` uses for its hand-overs.
   */
  | { kind: "launch-home"; path: string }
  /** An embedded session, live while the registry holds it. */
  | { kind: "session"; sessionId: string };

/** What a bundle holds. `generation` and `skills` are the cross-phase contract. */
export interface SessionBundleManifest {
  version: 1;
  agent: AgentType;
  /** The skills config generation this bundle's contents were last changed at. */
  generation: number;
  /** Catalog ids the bundle holds, sorted. */
  skills: string[];
  owner: SessionBundleOwner;
  /** Content digest per held id, so an unchanged skill is never rewritten. */
  digests: Record<string, string>;
  /** When the bundle was last materialized for a launch, epoch ms. */
  materializedAt: number;
}

export interface SessionBundle {
  key: string;
  /** The bundle folder itself. */
  dir: string;
  /** The folder a session is pointed at (`layout.root`). */
  root: string;
  manifest: SessionBundleManifest;
}

/**
 * How long an embedded session's bundle survives without the registry knowing its session: the
 * window between materializing it and the supervisor registering the driver that uses it. A
 * restore re-materializes, so a bundle swept here is rebuilt by the launch that needs it.
 */
export const SESSION_BUNDLE_LAUNCH_GRACE_MS = 10 * 60_000;

const MANIFEST = "manifest.json";
const STAGING = ".staging";
const KEY_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;

/** `<state>/session-skills`, resolved per call so a test's state home is always the one used. */
export function sessionSkillsRoot(): string {
  return join(stateDir(), "session-skills");
}

// ---- Liveness ----------------------------------------------------------------------------

/**
 * Whether an embedded session is live. Registered by the daemon at startup; a process that
 * registers nothing (a test, a tool) treats every session as live, so it never deletes a bundle
 * it cannot judge.
 */
let sessionLive: (sessionId: string) => boolean = () => true;

export function setSessionBundleLiveness(read: (sessionId: string) => boolean): void {
  sessionLive = read;
}

/** What the global cleanup needs to know about one session the registry holds. */
export type BundleSessionView = Pick<Session, "id" | "agent" | "runtime" | "state">;

/**
 * The sessions the registry holds. A process that registers nothing (a test, a tool) knows of no
 * session, so none holds back the global cleanup. Null while the daemon is starting and discovery
 * has not yet said which sessions survived the restart: a session it has not seen may still read
 * the links, so the cleanup holds every folder until the first pass reports.
 */
let liveSessions: (() => readonly BundleSessionView[]) | null = () => [];

export function setSessionBundleSessions(read: (() => readonly BundleSessionView[]) | null): void {
  liveSessions = read;
}

function ownerLive(manifest: SessionBundleManifest, now: number): boolean {
  if (manifest.owner.kind === "launch-home") return existsSync(manifest.owner.path);
  if (sessionLive(manifest.owner.sessionId)) return true;
  return now - manifest.materializedAt < SESSION_BUNDLE_LAUNCH_GRACE_MS;
}

// ---- The duplicate rule ------------------------------------------------------------------

/**
 * Folders the reconciler is about to empty of our links. A link in one of them does not count
 * for the duplicate rule, so a bundle can take a skill over BEFORE its link goes and no running
 * session drops it. Empty until the global cleanup (a later phase) marks folders.
 */
const retiring = new Set<string>();

export function markRetiringSkillFolders(folders: readonly string[]): void {
  for (const folder of folders) retiring.add(resolve(folder));
}

export function clearRetiringSkillFolders(folders: readonly string[]): void {
  for (const folder of folders) retiring.delete(resolve(folder));
}

export function retiringSkillFolders(): string[] {
  return [...retiring];
}

/** The machine-wide folders a harness reads, per its `sessionSkills.readsGlobalSkillsOf`. */
export function globalSkillFoldersReadBy(agent: AgentType): string[] {
  const spec = HARNESS_CAPABILITIES[agent].sessionSkills;
  const readers: readonly AgentType[] = spec?.readsGlobalSkillsOf ?? [agent];
  const folders = new Set<string>();
  for (const owner of readers) {
    const skills = HARNESS_CAPABILITIES[owner].skills;
    if (skills) folders.add(skillsDirFor(skills));
  }
  return [...folders];
}

/**
 * Whether one of OUR links already delivers skill `id` to this harness: a `mission-` or
 * `fleet-` symbolic link, in a folder the harness reads and the reconciler is not retiring,
 * that resolves to something the harness can load.
 *
 * The ONE answer to "does a global link deliver this skill", shared by the bundle (which then
 * leaves the skill out, so it does not load twice) and the required-skill gate (which then
 * accepts it). Two checks would eventually disagree, and a gate that disagreed with the bundle
 * would refuse a skill the session demonstrably has, or accept one it does not.
 *
 * A dangling link delivers nothing, so the bundle carries that skill instead. Neither does a link
 * that points anywhere but this build's catalog copy of the skill, or whose target holds no
 * `SKILL.md`: the reconciler repairs that drift later, and until then the bundle carries the
 * skill. The target test is `skillInstallProblem`'s. A prefixed entry that is not a link is the
 * operator's own directory, not ours; it is not counted.
 */
export function globalLinkDelivers(agent: AgentType, id: string): boolean {
  for (const folder of globalSkillFoldersReadBy(agent)) {
    if (retiring.has(resolve(folder))) continue;
    for (const prefix of SKILL_DIR_PREFIXES) {
      const path = join(folder, `${prefix}${id}`);
      try {
        if (!lstatSync(path).isSymbolicLink()) continue;
        if (readlinkSync(path) !== skillSourceDir(id)) continue;
        if (statSync(join(path, "SKILL.md")).isFile()) return true;
      } catch {
        // Absent, or a link that no longer resolves: it delivers nothing.
      }
    }
  }
  return false;
}

// ---- Materialize and update ----------------------------------------------------------------

function specFor(agent: AgentType): SessionSkillsSpec | null {
  return HARNESS_CAPABILITIES[agent].sessionSkills;
}

function bundleRootDir(dir: string, spec: SessionSkillsSpec): string {
  return join(dir, ...spec.layout.root);
}

function bundleSkillsDir(dir: string, spec: SessionSkillsSpec): string {
  return join(dir, ...spec.layout.root, ...spec.layout.skills);
}

/** A deterministic digest of a skill directory's files: relative paths and bytes. */
function digestTree(dir: string): string {
  const hash = createHash("sha256");
  const walk = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = join(current, entry.name);
      const stat = statSync(path);
      const rel = relative(dir, path);
      if (stat.isDirectory()) {
        hash.update(`d:${rel}\0`);
        walk(path);
      } else if (stat.isFile()) {
        hash.update(`f:${rel}\0`);
        hash.update(readFileSync(path));
        hash.update("\0");
      }
    }
  };
  walk(dir);
  return hash.digest("hex");
}

function writeManifest(dir: string, manifest: SessionBundleManifest): void {
  const tmp = join(dir, `.${MANIFEST}.${randomUUID()}`);
  writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, join(dir, MANIFEST));
}

function readManifest(dir: string): SessionBundleManifest | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as Partial<SessionBundleManifest>;
    if (parsed.version !== 1 || typeof parsed.agent !== "string" || !Array.isArray(parsed.skills)) return null;
    if (typeof parsed.generation !== "number" || !parsed.owner || typeof parsed.materializedAt !== "number") return null;
    return { ...parsed, digests: parsed.digests ?? {} } as SessionBundleManifest;
  } catch {
    return null;
  }
}

/**
 * Publish one skill's copy by rename, so a session never reads half a skill.
 *
 * Staged in the bundle's own `.staging` folder rather than beside the live copies: a harness
 * that watches its skills folder (Claude 2.1.341 does) would otherwise load the half-written
 * sibling under the skill's own frontmatter name. A directory cannot be renamed over a
 * non-empty one, so a replacement moves the old copy aside first and removes it after; for
 * that instant the skill is absent, never partial.
 */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function publishSkill(dir: string, skillsDir: string, id: string): void {
  const staging = join(dir, STAGING);
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  const fresh = join(staging, `${id}-${randomUUID()}`);
  cpSync(skillSourceDir(id), fresh, { recursive: true, dereference: true, errorOnExist: true });
  const live = join(skillsDir, missionSkillDirName(id));
  // A link of the operator's under this name (`lstat`, so a dangling one too) gives way to the copy.
  const retired = present(live) ? join(staging, `retired-${id}-${randomUUID()}`) : null;
  if (retired) renameSync(live, retired);
  renameSync(fresh, live);
  if (retired) rmSync(retired, { recursive: true, force: true });
}

export interface BundleWriteResult {
  /** Whether any skill was added, replaced or removed. */
  changed: boolean;
  problems: string[];
  /**
   * Whether a folder too recent to be an abandoned partial write had no readable manifest, so it
   * could not be brought up to date. Not a problem on its own (the sweep removes it once its
   * grace ends), but the global cleanup must not count on it holding its skills.
   */
  unsettled?: boolean;
}

/**
 * Make one bundle's skills folder hold exactly `wanted`, minus what a global link already
 * delivers. Writes the manifest when anything moved.
 */
function writeBundleSkills(
  dir: string,
  spec: SessionSkillsSpec,
  manifest: SessionBundleManifest,
  wanted: ReadonlySet<string>,
  generation: number,
): { manifest: SessionBundleManifest } & BundleWriteResult {
  const skillsDir = bundleSkillsDir(dir, spec);
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  const problems: string[] = [];
  const include = new Set([...wanted].filter((id) => !globalLinkDelivers(manifest.agent, id)));
  const held = new Set<string>();
  const digests: Record<string, string> = {};
  let changed = false;

  for (const name of readdirSync(skillsDir)) {
    const id = skillIdFromDirName(name);
    // Nothing but our own copies is ever written here; anything else is left alone. That includes
    // a link: our copies are real folders, and a harness whose private home is this folder
    // (Codex's `CODEX_HOME`) links the operator's own skills beside them, under any name.
    if (id === null) continue;
    if (include.has(id)) continue;
    if (lstatSync(join(skillsDir, name)).isSymbolicLink()) continue;
    rmSync(join(skillsDir, name), { recursive: true, force: true });
    changed = true;
  }

  for (const id of [...include].sort()) {
    try {
      const digest = digestTree(skillSourceDir(id));
      const live = join(skillsDir, missionSkillDirName(id));
      if (manifest.digests[id] !== digest || !existsSync(live)) {
        publishSkill(dir, skillsDir, id);
        changed = true;
      }
      digests[id] = digest;
      held.add(id);
    } catch (err) {
      problems.push(`couldn't copy ${id} into ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const next: SessionBundleManifest = {
    ...manifest,
    skills: [...held].sort(),
    digests,
    generation: changed ? generation : manifest.generation,
  };
  const manifestMoved = JSON.stringify(next) !== JSON.stringify(manifest);
  try {
    if (manifestMoved || !existsSync(join(dir, MANIFEST))) writeManifest(dir, next);
  } catch (err) {
    // The copies above already moved; losing `changed` here would skip the reload they owe.
    problems.push(`couldn't record the manifest of ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { manifest: next, changed, problems };
}

function keyFor(owner: SessionBundleOwner): string {
  if (owner.kind === "session") {
    const key = owner.sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
    if (KEY_PATTERN.test(key)) return key;
  }
  return `launch-${randomUUID()}`;
}

export interface MaterializeInput {
  agent: AgentType;
  owner: SessionBundleOwner;
  config: SkillsDeliveryConfig;
  catalog?: Catalog;
  now?: number;
}

/**
 * Build (or, for an embedded session being restored, refresh) the bundle for one launch, before
 * the agent starts. Null when the harness declares no session delivery. Throws only on a
 * failure to create the folder itself; a single skill that cannot be copied is reported in the
 * result and left out, and the launch goes on with the rest.
 */
export function materializeSessionBundle(input: MaterializeInput): (SessionBundle & { problems: string[] }) | null {
  const spec = specFor(input.agent);
  if (!spec) return null;
  const now = input.now ?? Date.now();
  // Cheap, and it keeps abandoned launches from accumulating without waiting for a toggle.
  sweepSessionBundles(now);
  const catalog = input.catalog ?? readCatalog();
  const key = keyFor(input.owner);
  const dir = join(sessionSkillsRoot(), key);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = readManifest(dir);
  const base: SessionBundleManifest = existing && existing.agent === input.agent
    ? { ...existing, owner: input.owner, materializedAt: now }
    : { version: 1, agent: input.agent, generation: input.config.generation, skills: [], owner: input.owner, digests: {}, materializedAt: now };
  // An unreadable catalog yields nothing to copy, which is the safe answer for one launch.
  const wanted = catalog.readable ? desiredSkillIds(input.config, catalog) : new Set<string>();
  const written = writeBundleSkills(dir, spec, base, wanted, input.config.generation);
  if (!existing || existing.materializedAt !== now) writeManifest(dir, written.manifest);
  rememberKey(written.manifest, key);
  return { key, dir, root: bundleRootDir(dir, spec), manifest: written.manifest, problems: written.problems };
}

/** Every bundle on disk, with its manifest (null when unreadable). */
function listBundles(): Array<{ key: string; dir: string; manifest: SessionBundleManifest | null }> {
  let keys: string[];
  try {
    keys = readdirSync(sessionSkillsRoot());
  } catch {
    return [];
  }
  return keys
    .filter((key) => KEY_PATTERN.test(key) && !key.startsWith("."))
    .map((key) => {
      const dir = join(sessionSkillsRoot(), key);
      return { key, dir, manifest: readManifest(dir) };
    });
}

function removeBundle(key: string, dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  forgetKey(key);
}

/** Whether a folder with no readable manifest is old enough to be an abandoned partial write. */
function abandoned(dir: string, now: number): boolean {
  try {
    return now - statSync(dir).mtimeMs >= SESSION_BUNDLE_LAUNCH_GRACE_MS;
  } catch {
    return false;
  }
}

/**
 * Apply the current skills config to every live bundle, removing the dead ones on the way.
 * Called on every toggle after the global links are reconciled, so the duplicate rule sees the
 * links as they now stand. `generation` is stamped on a bundle whose contents moved; the caller
 * bumps the config to that same generation when `changed`, which is what owes live sessions a
 * reload.
 */
export function updateLiveBundles(config: SkillsDeliveryConfig, catalog: Catalog, generation: number, now = Date.now()): BundleWriteResult {
  const out: BundleWriteResult = { changed: false, problems: [] };
  // Nothing is known about the catalog, so nothing is changed: an unreadable catalog would
  // otherwise read as "every skill was removed" and empty every live session's folder.
  if (config.enabled && !catalog.readable) return out;
  const wanted = desiredSkillIds(config, catalog);
  // A folder that cannot be removed is reported and left for the next sweep; it must not end
  // the pass, or an earlier bundle's change would go unreported and owe no reload.
  const remove = (key: string, dir: string): void => {
    try {
      removeBundle(key, dir);
    } catch (err) {
      out.problems.push(`couldn't remove the session skill folder ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  for (const { key, dir, manifest } of listBundles()) {
    if (!manifest) {
      if (abandoned(dir, now)) remove(key, dir);
      else out.unsettled = true;
      continue;
    }
    if (!ownerLive(manifest, now)) {
      remove(key, dir);
      continue;
    }
    const spec = specFor(manifest.agent);
    if (!spec) continue;
    try {
      const written = writeBundleSkills(dir, spec, manifest, wanted, generation);
      out.changed ||= written.changed;
      out.problems.push(...written.problems);
    } catch (err) {
      out.problems.push(`couldn't update the session skill folder ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return out;
}

/**
 * Every bundle whose owner is alive, with the folder its session is pointed at. Read-only: it
 * neither updates nor removes anything, so a caller acting on a harness's own channel (a home
 * overlay that links the copies) sees the bundles exactly as the last update left them.
 */
export function liveSessionBundles(now = Date.now()): SessionBundle[] {
  const out: SessionBundle[] = [];
  for (const { key, dir, manifest } of listBundles()) {
    if (!manifest || !ownerLive(manifest, now)) continue;
    const spec = specFor(manifest.agent);
    if (spec) out.push({ key, dir, root: bundleRootDir(dir, spec), manifest });
  }
  return out;
}

/**
 * Remove a bundle a launch made but could not hand to its agent, so nothing reads its manifest
 * as delivered: discovery would otherwise bind a terminal session to it, and the required-skill
 * gate would accept skills that session never received.
 */
export function discardSessionBundle(key: string): void {
  removeBundle(key, join(sessionSkillsRoot(), key));
}

/**
 * Discard the bundle an embedded session was launched with, for a runtime that refused it after
 * `prepareSessionSkills` had already handed it over. Keyed the way that launch keyed it.
 */
export function discardEmbeddedSessionBundle(sessionId: string): void {
  const key = keyFor({ kind: "session", sessionId });
  if (!key.startsWith("launch-")) discardSessionBundle(key);
}

/** Remove every bundle whose owner has gone. Run at daemon start and after a session leaves. */
export function sweepSessionBundles(now = Date.now()): string[] {
  const removed: string[] = [];
  for (const { key, dir, manifest } of listBundles()) {
    if (manifest ? ownerLive(manifest, now) : !abandoned(dir, now)) continue;
    removeBundle(key, dir);
    removed.push(key);
  }
  return removed;
}

/**
 * A session left (`session_remove`). Its embedded bundle goes now; a terminal bundle goes once
 * its launch home has, which by then it normally has. Never deletes a bundle a live owner holds.
 */
export function releaseSessionBundles(sessionId: string, now = Date.now()): void {
  boundSessions.delete(sessionId);
  missionLaunched.delete(sessionId);
  for (const { key, dir, manifest } of listBundles()) {
    if (manifest?.owner.kind === "session" && manifest.owner.sessionId === sessionId && !sessionLive(sessionId)) {
      removeBundle(key, dir);
    }
  }
  sweepSessionBundles(now);
}

// ---- Session lookup ----------------------------------------------------------------------

/**
 * Terminal sessions seen beneath a Mission Control launch home, with or without a bundle: what
 * tells a session Mission Control started from one the operator started in a pane of their own.
 * Filled on every first sighting, so it needs no persistence across a restart.
 */
const missionLaunched = new Set<string>();
/** Terminal sessions seen beneath a bundle's launch home: session id -> bundle key. */
const boundSessions = new Map<string, string>();
/** Launch home -> bundle key, for terminal bundles this process made or has read. */
const launchHomes = new Map<string, string>();

function rememberKey(manifest: SessionBundleManifest, key: string): void {
  if (manifest.owner.kind === "launch-home") launchHomes.set(manifest.owner.path, key);
}

function forgetKey(key: string): void {
  for (const [home, known] of launchHomes) if (known === key) launchHomes.delete(home);
  for (const [id, known] of boundSessions) if (known === key) boundSessions.delete(id);
}

/**
 * Discovery saw a terminal agent beneath a Mission Control launch home. Ties that session to
 * the launch's bundle, so the required-skill gate can read what it holds. Called on every first
 * sighting, including after a daemon restart, so the tie needs no persistence.
 */
export function bindSessionBundleSighting(launchHome: string | null | undefined, sessionId: string): void {
  if (!launchHome) return;
  missionLaunched.add(sessionId);
  let key = launchHomes.get(launchHome);
  if (!key) {
    const found = listBundles().find(({ manifest }) =>
      manifest?.owner.kind === "launch-home" && manifest.owner.path === launchHome);
    if (!found?.manifest) return;
    key = found.key;
    rememberKey(found.manifest, key);
  }
  boundSessions.set(sessionId, key);
}

/** The bundle a live session runs with, or null when it was launched without one. */
export function sessionBundleFor(session: { id: string }): SessionBundleManifest | null {
  const keys: string[] = [];
  const bound = boundSessions.get(session.id);
  if (bound) keys.push(bound);
  const own = keyFor({ kind: "session", sessionId: session.id });
  if (!own.startsWith("launch-")) keys.push(own);
  for (const key of keys) {
    const manifest = readManifest(join(sessionSkillsRoot(), key));
    if (manifest) return manifest;
  }
  return null;
}

/** Native copies retain their content digest across daemon upgrades and restarts. */
export function sessionSkillCopyIsCurrent(session: { id: string }, id: string): boolean {
  const bundle = sessionBundleFor(session);
  if (!bundle?.skills.includes(id)) return true;
  try { return bundle.digests[id] === digestTree(skillSourceDir(id)); }
  catch { return false; }
}

/**
 * Running sessions Mission Control started that load our skills from `folder`'s links alone: no
 * folder of their own, because they launched before the session-scoped-skills preview was on, or
 * on a runtime or a trust answer that gave them none. A running session cannot be handed a folder,
 * so removing those links would take its skills away; the cleanup keeps them until it ends.
 * Sessions the operator started outside Mission Control are not counted: losing the links is
 * what the cleanup is for. Null when the running sessions are not known yet.
 */
export function sessionsOnlyOnGlobalLinks(folder: string): string[] | null {
  if (liveSessions === null) return null;
  const target = resolve(folder);
  const out: string[] = [];
  for (const session of liveSessions()) {
    if (session.state === "exited") continue;
    if (session.runtime !== "sdk" && !missionLaunched.has(session.id)) continue;
    if (!globalSkillFoldersReadBy(session.agent).some((read) => resolve(read) === target)) continue;
    if (sessionBundleFor(session) === null) out.push(session.id);
  }
  return out;
}

/** For tests: forget every in-memory tie and retiring folder. */
export function resetSessionBundleState(): void {
  boundSessions.clear();
  missionLaunched.clear();
  liveSessions = () => [];
  launchHomes.clear();
  retiring.clear();
  sessionLive = () => true;
}
