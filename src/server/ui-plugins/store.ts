import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { describeParts, readManifest, type PluginManifest } from "@shared/plugin-api/v1/manifest.ts";
import {
  NO_UI_PLUGIN_SCREENS, UI_PLUGIN_CHANGES_SHOWN, UI_PLUGIN_FILES_CHANGED, UI_PLUGIN_LIMIT, UI_PLUGIN_SLOT_KINDS, UI_PLUGIN_UNCHECKED,
  isExactCommit, isPluginLink, pluginSourceLabel,
  type SetUiPluginScreens, type UiPluginFileChange, type UiPluginFolderState, type UiPluginGitSource, type UiPluginScreenSlot, type UiPluginScreens,
  type UiPluginSource, type UiPluginVersionView, type UiPluginView,
} from "@shared/ui-plugins.ts";
import { UI_PLUGINS_DIR } from "../config.ts";
import { getAppConfig, inTransaction, openDb, setAppConfig } from "../db.ts";
import {
  PluginCopyCheck, PluginFilesError, PluginFolderLook, deleteOtherCopies, inspectPluginFolder, keepPluginCopy, type PluginFile, type PluginFiles,
} from "./files.ts";
import { GitPlugins, gitSourceKey, type GitPluginReading } from "./git-source.ts";

/**
 * Which plugins the operator added, which exact copy of each they approved, and whether it may
 * run, and which of their screens stand in for the built-in ones. The only writer of `ui_plugins`,
 * `ui_plugin_versions`, the `plugins` settings entry and the copies on disk.
 *
 * Nothing here decides who may ask. Routes do that before they call.
 */

type VersionStatus = "waiting" | "current" | "previous";

interface PluginRow {
  id: string;
  source_json: string;
  enabled: number;
  last_checked_at: number | null;
  check_error: string | null;
}
interface VersionRow {
  plugin_id: string;
  status: VersionStatus;
  fingerprint: string;
  added_at: number;
  approved_at: number | null;
  commit_oid: string | null;
}
/** What a daily check needs to know about one plugin from Git. */
export interface UiPluginToCheck {
  source: UiPluginGitSource;
  /** Commits whose files are already kept, so they are not downloaded again. */
  commits: ReadonlySet<string>;
}

export type UiPluginRefusal = { ok: false; status: 400 | 404 | 409; problems: string[] };
export type UiPluginResult = { ok: true; plugin: UiPluginView } | UiPluginRefusal;
export type UiPluginAddResult =
  | { ok: true; plugin: UiPluginView; /** False when these exact files are already approved. */ waiting: boolean }
  | UiPluginRefusal;

/** The only answer to "approved, turned on and unchanged on disk?" */
export type UiPluginRunnable =
  | { ok: true; fingerprint: string; dir: string; manifest: PluginManifest; files: readonly PluginFile[] }
  | { ok: false; reason: "unknown" | "not_approved" | "off" | "files_changed" | "unsupported" };

/** A copy's stored text, read once: a fingerprint always means the same files. */
interface CopyContents {
  files: PluginFile[];
  manifest: PluginManifest | null;
  problems: string[];
  view: Pick<UiPluginVersionView, "manifest" | "adds" | "notes" | "fileCount" | "bytes">;
}

const gone: UiPluginRefusal = { ok: false, status: 404, problems: ["This plugin is no longer in Mission Control."] };
const SLOTS = Object.keys(UI_PLUGIN_SLOT_KINDS) as UiPluginScreenSlot[];
const conflict = (problem: string): UiPluginRefusal => ({ ok: false, status: 409, problems: [problem] });
const refusalOf = (error: unknown): UiPluginRefusal => {
  if (error instanceof PluginFilesError) return { ok: false, status: 400, problems: error.problems };
  throw error;
};

export class UiPluginStore {
  private readonly contents = new Map<string, CopyContents>();
  private readonly checks = new Map<string, PluginCopyCheck>();
  /** Whether each approved copy was exact when last checked. Absent until it is checked. */
  private readonly checked = new Map<string, boolean>();
  private readonly listeners = new Set<() => void>();
  /** What each folder plugin's folder held when it was last looked at. */
  private readonly looks = new Map<string, PluginFolderLook>();
  /** Changes run one at a time, so a copy is never deleted while another change relies on it. */
  private work: Promise<unknown> = Promise.resolve();

  /** How plugins from Git are read. */
  readonly git: GitPlugins;

  constructor(private readonly options: { dir?: string; now?: () => number; git?: GitPlugins } = {}) {
    this.git = options.git ?? new GitPlugins();
  }

  private get db(): DatabaseSync { return openDb(); }
  private get dir(): string { return this.options.dir ?? UI_PLUGINS_DIR; }
  private now(): number { return (this.options.now ?? Date.now)(); }

  onChanged(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * Check every approved copy and clear away what no version names. Called when plugins turn on.
   * From this call until its check ends, `list` says a copy is unchecked: its files may have
   * changed while plugins were off.
   */
  start(): Promise<void> {
    this.checks.clear();
    this.checked.clear();
    return this.serially(async () => {
      await this.checkCurrent();
      await this.tidy();
      this.announce();
    });
  }

  /** Check the approved copies again, so Settings shows a change made on disk since the last look. */
  refresh(): Promise<void> {
    return this.serially(async () => {
      if (await this.checkCurrent()) this.announce();
    });
  }

  list(): UiPluginView[] {
    const versions = this.db.prepare("SELECT plugin_id, status, fingerprint, added_at, approved_at, commit_oid FROM ui_plugin_versions").all() as unknown as VersionRow[];
    return (this.db.prepare("SELECT id, source_json, enabled, last_checked_at, check_error FROM ui_plugins ORDER BY created_at, id").all() as unknown as PluginRow[])
      .map((plugin) => this.view(plugin, versions.filter((row) => row.plugin_id === plugin.id)));
  }

  get(id: string): UiPluginView | null {
    return this.list().find((plugin) => plugin.id === id) ?? null;
  }

  /**
   * Copy the plugin at a folder's path or a Git link and leave it waiting for approval. Adding the
   * same place again offers what it holds now.
   */
  async add(from: string): Promise<UiPluginAddResult> {
    try {
      if (!isPluginLink(from)) return await this.serially(() => this.addFolder(from));
      // Downloading can take a minute, so it happens before this plugin's turn and holds nobody up.
      const { source, commit, files } = await this.git.open(from);
      return await this.serially(() => this.offer(source, gitSourceKey(source), files!, commit));
    } catch (error) {
      return refusalOf(error);
    }
  }

  private async addFolder(path: string): Promise<UiPluginAddResult> {
    const folder = await inspectPluginFolder(path, { avoid: this.dir });
    return this.offer({ kind: "folder", path: folder.root }, `folder:${folder.root}`, folder, null);
  }

  /** Keep a copy of these files and leave it waiting, unless they are the approved ones already. */
  private async offer(source: UiPluginSource, sourceKey: string, files: PluginFiles, commit: string | null): Promise<UiPluginAddResult> {
    if (!files.reading.manifest) return { ok: false, status: 400, problems: files.reading.problems };
    const known = this.db.prepare("SELECT id FROM ui_plugins WHERE source_key = ?").get(sourceKey) as { id: string } | undefined;
    if (!known) {
      const { total } = this.db.prepare("SELECT count(*) AS total FROM ui_plugins").get() as { total: number };
      if (total >= UI_PLUGIN_LIMIT) return conflict(`Mission Control can hold ${UI_PLUGIN_LIMIT} plugins. Remove one, then add this one again.`);
    }
    await keepPluginCopy(files, this.dir);
    const now = this.now();
    const id = known?.id ?? randomBytes(8).toString("hex");
    const checkedAt = source.kind === "git" ? now : null;
    const waiting = this.fingerprintOf(id, "current") !== files.fingerprint;
    inTransaction(() => {
      if (known) {
        // The link added last says which branch is followed from now on.
        this.db.prepare("UPDATE ui_plugins SET source_json = ?, last_checked_at = ?, check_error = NULL, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(source), checkedAt, now, id);
      } else {
        this.db.prepare("INSERT INTO ui_plugins (id, source_key, source_json, enabled, created_at, updated_at, last_checked_at) VALUES (?, ?, ?, 1, ?, ?, ?)")
          .run(id, sourceKey, JSON.stringify(source), now, now, checkedAt);
      }
      // These exact files are already approved. Copying them again repaired them if they were damaged.
      this.setWaiting(id, waiting ? files : null, commit, now);
    });
    await this.checkCurrent();
    await this.tidy();
    this.announce();
    return { ok: true, plugin: this.get(id)!, waiting };
  }

  /** Replace what waits, or leave nothing waiting. Runs inside the caller's transaction. */
  private setWaiting(id: string, files: PluginFiles | null, commit: string | null, now: number): void {
    this.db.prepare("DELETE FROM ui_plugin_versions WHERE plugin_id = ? AND status = 'waiting'").run(id);
    if (!files) return;
    this.db.prepare(
      `INSERT INTO ui_plugin_versions (plugin_id, status, fingerprint, manifest_json, files_json, added_at, approved_at, commit_oid)
       VALUES (?, 'waiting', ?, ?, ?, ?, NULL, ?)`,
    ).run(id, files.fingerprint, files.manifestText, JSON.stringify(files.files), now, commit);
  }

  /** The plugins from Git whose last check is older than `age`. One that follows an exact commit has nothing newer. */
  dueForCheck(age: number): string[] {
    const now = this.now();
    return (this.db.prepare("SELECT id, last_checked_at FROM ui_plugins ORDER BY last_checked_at, id").all() as unknown as Pick<PluginRow, "id" | "last_checked_at">[])
      // A time still to come means the clock was set back. Waiting for it could take years.
      .filter((row) => row.last_checked_at === null || now - row.last_checked_at >= age || row.last_checked_at > now)
      .filter((row) => this.toCheck(row.id) !== null)
      .map((row) => row.id);
  }

  toCheck(id: string): UiPluginToCheck | null {
    const source = this.sourceOf(id);
    if (source?.kind !== "git" || isExactCommit(source.ref)) return null;
    const commits = this.db.prepare("SELECT commit_oid FROM ui_plugin_versions WHERE plugin_id = ? AND commit_oid IS NOT NULL").all(id) as Array<{ commit_oid: string }>;
    return { source, commits: new Set(commits.map((row) => row.commit_oid)) };
  }

  /**
   * Keep what one check found: a newer version waits, and a failure only says why. What waits is
   * always what the source holds now, so files that are running or were before it leave nothing
   * waiting. Ignored when the plugin was removed or pointed somewhere else during the check, and
   * once `stop` says plugins were turned off.
   */
  recordCheck(id: string, asked: UiPluginGitSource, found: GitPluginReading | { problems: string[] }, stop?: AbortSignal): Promise<void> {
    return this.serially(async () => {
      if (stop?.aborted) return;
      if (JSON.stringify(this.sourceOf(id)) !== JSON.stringify(asked)) return;
      const failed = async (problems: string[]): Promise<void> => {
        this.db.prepare("UPDATE ui_plugins SET last_checked_at = ?, check_error = ? WHERE id = ?").run(this.now(), problems.join(" "), id);
        this.announce();
      };
      if ("problems" in found) return failed(found.problems);
      const { source, commit, files } = found;
      if (files && !files.reading.manifest) return failed(["The newest version cannot be used.", ...files.reading.problems]);
      const kept = this.versions(id);
      const fingerprint = files?.fingerprint ?? kept.find((version) => version.commit_oid === commit)?.fingerprint;
      // Only a commit that is kept is not downloaded. It can have been replaced since: the next check reads it.
      if (fingerprint === undefined) return;
      const same = kept.filter((version) => version.fingerprint === fingerprint);
      if (same.length === 0 && files) {
        try {
          await keepPluginCopy(files, this.dir);
        } catch (error) {
          if (stop?.aborted) return;
          return failed(refusalOf(error).problems);
        }
        // The copy just made is deleted with the other unused ones, once plugins are on again.
        if (stop?.aborted) return;
      }
      const now = this.now();
      inTransaction(() => {
        if (same.length === 0) this.setWaiting(id, files, commit, now);
        else if (same.some((version) => version.status !== "waiting")) this.setWaiting(id, null, null, now);
        else this.db.prepare("UPDATE ui_plugin_versions SET commit_oid = ? WHERE plugin_id = ? AND status = 'waiting'").run(commit, id);
        this.db.prepare("UPDATE ui_plugins SET source_json = ?, last_checked_at = ?, check_error = NULL WHERE id = ?").run(JSON.stringify(source), now, id);
      });
      await this.tidy();
      this.announce();
    });
  }

  /** What the folder of an approved plugin holds now. Files that are running, or ran before them, are nothing new. */
  async folderNow(id: string): Promise<UiPluginFolderState> {
    const source = this.sourceOf(id);
    if (source?.kind !== "folder" || !this.fingerprintOf(id, "current")) return { state: "same" };
    let look = this.looks.get(id);
    if (!look) this.looks.set(id, look = new PluginFolderLook(source.path, this.dir));
    try {
      const folder = await look.read();
      if (!folder || [this.fingerprintOf(id, "current"), this.fingerprintOf(id, "previous")].includes(folder.fingerprint)) return { state: "same" };
      return folder.reading.manifest ? { state: "changed", fingerprint: folder.fingerprint } : { state: "broken", problems: folder.reading.problems };
    } catch (error) {
      return { state: "broken", problems: refusalOf(error).problems };
    }
  }

  /**
   * Leave the files an approved plugin's folder holds now waiting, when they are still the ones
   * `fingerprint` names. The approval that follows is for exactly those.
   */
  offerFolder(id: string, fingerprint: string): Promise<UiPluginAddResult> {
    return this.serially(async () => {
      const source = this.sourceOf(id);
      if (!source) return gone;
      if (source.kind !== "folder") return conflict("This plugin did not come from a folder.");
      // The first approval is given in the window that says what the plugin is.
      if (!this.fingerprintOf(id, "current")) return conflict("Approve this plugin before you load changes to it.");
      const folder = await inspectPluginFolder(source.path, { avoid: this.dir });
      if (folder.fingerprint !== fingerprint) return conflict("The files changed again. Choose Load changes once more.");
      return this.offer(source, `folder:${source.path}`, folder, null);
    }).catch(refusalOf);
  }

  /** Why this approval cannot be given now, or null. Asked before the operator's click is spent. */
  approvalRefusal(id: string, fingerprint: string): UiPluginRefusal | null {
    if (!this.exists(id)) return gone;
    return this.fingerprintOf(id, "waiting") === fingerprint
      ? null
      : conflict("This plugin changed since you opened this window. Read the new version before you approve it.");
  }

  /** Approve one exact waiting copy. The version that was running becomes the previous one. */
  approve(id: string, fingerprint: string): Promise<UiPluginResult> {
    return this.serially(async () => {
      const refusal = this.approvalRefusal(id, fingerprint);
      if (refusal) return refusal;
      const contents = this.read(id, "waiting", fingerprint);
      if (!contents.manifest) return conflict(contents.problems.join(" "));
      // Read every byte again, so the copy that starts running is the one the window described.
      const check = new PluginCopyCheck(join(this.dir, fingerprint), contents.files);
      if (!await check.exact()) return conflict("The files Mission Control copied have changed. Add the plugin again.");
      this.checks.set(fingerprint, check);
      this.checked.set(fingerprint, true);
      const now = this.now();
      inTransaction(() => {
        this.db.prepare("DELETE FROM ui_plugin_versions WHERE plugin_id = ? AND status = 'previous'").run(id);
        this.db.prepare("UPDATE ui_plugin_versions SET status = 'previous' WHERE plugin_id = ? AND status = 'current'").run(id);
        this.db.prepare("UPDATE ui_plugin_versions SET status = 'current', approved_at = ? WHERE plugin_id = ? AND status = 'waiting'").run(now, id);
        this.db.prepare("UPDATE ui_plugins SET updated_at = ? WHERE id = ?").run(now, id);
      });
      await this.tidy();
      this.announce();
      return { ok: true, plugin: this.get(id)! };
    });
  }

  /**
   * Run the version before this one, and keep this one as the version before it. Both were
   * approved, so it needs no new approval. Every byte of its copy is read again first.
   */
  goBack(id: string): Promise<UiPluginResult> {
    return this.serially(async () => {
      if (!this.exists(id)) return gone;
      const fingerprint = this.fingerprintOf(id, "previous");
      if (!fingerprint || !this.fingerprintOf(id, "current")) return conflict("There is no earlier version to go back to.");
      const contents = this.read(id, "previous", fingerprint);
      if (!contents.manifest) return conflict(contents.problems.join(" "));
      const check = new PluginCopyCheck(join(this.dir, fingerprint), contents.files);
      if (!await check.exact()) return conflict("The files kept for that version are not the ones you approved, so it cannot run.");
      this.checks.set(fingerprint, check);
      this.checked.set(fingerprint, true);
      inTransaction(() => {
        // One row of each status is allowed at any moment, so one of the two steps aside.
        const previous = this.db.prepare("SELECT * FROM ui_plugin_versions WHERE plugin_id = ? AND status = 'previous'").get(id) as Record<string, string | number | null>;
        this.db.prepare("DELETE FROM ui_plugin_versions WHERE plugin_id = ? AND status = 'previous'").run(id);
        this.db.prepare("UPDATE ui_plugin_versions SET status = 'previous' WHERE plugin_id = ? AND status = 'current'").run(id);
        const row = { ...previous, status: "current" };
        const columns = Object.keys(row);
        this.db.prepare(`INSERT INTO ui_plugin_versions (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(row));
        this.db.prepare("UPDATE ui_plugins SET updated_at = ? WHERE id = ?").run(this.now(), id);
      });
      this.announce();
      return { ok: true, plugin: this.get(id)! };
    });
  }

  setEnabled(id: string, enabled: boolean): Promise<UiPluginResult> {
    return this.serially(async () => {
      if (!this.exists(id)) return gone;
      this.db.prepare("UPDATE ui_plugins SET enabled = ?, updated_at = ? WHERE id = ?").run(enabled ? 1 : 0, this.now(), id);
      this.announce();
      return { ok: true, plugin: this.get(id)! };
    });
  }

  /** Forget a plugin and delete its copies. Its own folder is not touched. */
  remove(id: string): Promise<{ ok: true } | UiPluginRefusal> {
    return this.serially(async () => {
      if (!this.exists(id)) return gone;
      inTransaction(() => {
        // Its versions go with it (`ON DELETE CASCADE`).
        this.db.prepare("DELETE FROM ui_plugins WHERE id = ?").run(id);
        const screens = this.screens();
        const left = { ...screens };
        for (const slot of SLOTS) if (screens[slot]?.pluginId === id) left[slot] = null;
        if (SLOTS.some((slot) => left[slot] !== screens[slot])) setAppConfig(APP_CONFIG_ENTRIES.plugins, left);
      });
      await this.tidy();
      this.announce();
      return { ok: true };
    });
  }

  /** The chosen board and conversation window, whether or not their plugins can run now. */
  screens(): UiPluginScreens {
    const stored = APP_CONFIG_ENTRIES.plugins.schema.safeParse(getAppConfig(APP_CONFIG_ENTRIES.plugins));
    return stored.success ? stored.data : NO_UI_PLUGIN_SCREENS;
  }

  /**
   * Put a plugin's screen in place of a built-in one, or the built-in one back. Only a screen of
   * the right kind in an approved version can be chosen. The choice outlives the plugin being
   * turned off or its files changing, so it is there again when the plugin is.
   */
  chooseScreens(change: SetUiPluginScreens): Promise<{ ok: true; screens: UiPluginScreens } | UiPluginRefusal> {
    return this.serially(async () => {
      for (const slot of SLOTS) {
        const choice = change[slot];
        if (!choice) continue;
        const plugin = this.get(choice.pluginId);
        if (!plugin) return gone;
        const kind = UI_PLUGIN_SLOT_KINDS[slot];
        if (!plugin.current?.manifest?.screens.some((screen) => screen.id === choice.screen && screen.kind === kind)) {
          return conflict(`The approved version of ${plugin.name} has no such screen.`);
        }
      }
      const screens = { ...this.screens(), ...change };
      setAppConfig(APP_CONFIG_ENTRIES.plugins, screens);
      this.announce();
      return { ok: true, screens };
    });
  }

  async runnable(id: string): Promise<UiPluginRunnable> {
    const before = this.runnableRow(id);
    if (!before.ok) return before;
    const { fingerprint } = before;
    const contents = this.read(id, "current", fingerprint);
    if (!contents.manifest) return { ok: false, reason: "unsupported" };
    const exact = await this.checkFor(fingerprint, contents.files).exact();
    // Reading takes a moment. A plugin turned off, removed or replaced meanwhile must not run.
    const after = this.runnableRow(id);
    if (!after.ok) return after;
    if (after.fingerprint !== fingerprint) return this.runnable(id);
    if (this.noteCheck(fingerprint, exact)) this.announce();
    if (!exact) return { ok: false, reason: "files_changed" };
    return { ok: true, fingerprint, dir: join(this.dir, fingerprint), manifest: contents.manifest, files: contents.files };
  }

  private runnableRow(id: string): { ok: true; fingerprint: string } | Extract<UiPluginRunnable, { ok: false }> {
    const plugin = this.db.prepare("SELECT enabled FROM ui_plugins WHERE id = ?").get(id) as { enabled: number } | undefined;
    if (!plugin) return { ok: false, reason: "unknown" };
    const fingerprint = this.fingerprintOf(id, "current");
    if (!fingerprint) return { ok: false, reason: "not_approved" };
    return plugin.enabled === 1 ? { ok: true, fingerprint } : { ok: false, reason: "off" };
  }

  private exists(id: string): boolean {
    return this.db.prepare("SELECT 1 FROM ui_plugins WHERE id = ?").get(id) !== undefined;
  }

  private sourceOf(id: string): UiPluginSource | null {
    const row = this.db.prepare("SELECT source_json FROM ui_plugins WHERE id = ?").get(id) as { source_json: string } | undefined;
    return row ? JSON.parse(row.source_json) as UiPluginSource : null;
  }

  private versions(id: string): Pick<VersionRow, "status" | "fingerprint" | "commit_oid">[] {
    return this.db.prepare("SELECT status, fingerprint, commit_oid FROM ui_plugin_versions WHERE plugin_id = ?").all(id) as unknown as VersionRow[];
  }

  private fingerprintOf(id: string, status: VersionStatus): string | null {
    const row = this.db.prepare("SELECT fingerprint FROM ui_plugin_versions WHERE plugin_id = ? AND status = ?").get(id, status) as { fingerprint: string } | undefined;
    return row?.fingerprint ?? null;
  }

  private read(id: string, status: VersionStatus, fingerprint: string): CopyContents {
    const known = this.contents.get(fingerprint);
    if (known) return known;
    const row = this.db.prepare("SELECT manifest_json, files_json FROM ui_plugin_versions WHERE plugin_id = ? AND status = ?")
      .get(id, status) as { manifest_json: string; files_json: string };
    const files = JSON.parse(row.files_json) as PluginFile[];
    const { manifest, notes, problems } = readManifest(row.manifest_json, files.map((file) => file.path));
    const contents: CopyContents = {
      files,
      manifest,
      problems,
      view: {
        manifest,
        adds: manifest ? describeParts(manifest) : [],
        notes,
        fileCount: files.length,
        bytes: files.reduce((sum, file) => sum + file.size, 0),
      },
    };
    this.contents.set(fingerprint, contents);
    return contents;
  }

  private view(plugin: PluginRow, versions: VersionRow[]): UiPluginView {
    const source = JSON.parse(plugin.source_json) as UiPluginSource;
    const version = (status: VersionStatus): UiPluginVersionView | null => {
      const row = versions.find((candidate) => candidate.status === status);
      if (!row) return null;
      return { fingerprint: row.fingerprint, ...this.read(plugin.id, status, row.fingerprint).view, addedAt: row.added_at, approvedAt: row.approved_at, commit: row.commit_oid };
    };
    const [current, waiting, previous] = [version("current"), version("waiting"), version("previous")];
    const problem = !current ? null
      : !current.manifest ? this.read(plugin.id, "current", current.fingerprint).problems.join(" ")
      : !this.checked.has(current.fingerprint) ? UI_PLUGIN_UNCHECKED
      : this.checked.get(current.fingerprint) ? null
      : UI_PLUGIN_FILES_CHANGED;
    return {
      id: plugin.id,
      name: (current ?? waiting)?.manifest?.displayName ?? pluginSourceLabel(source),
      source,
      enabled: plugin.enabled === 1,
      problem,
      waiting,
      current,
      previous,
      changes: current && waiting
        ? changedFiles(this.read(plugin.id, "current", current.fingerprint).files, this.read(plugin.id, "waiting", waiting.fingerprint).files)
        : null,
      lastCheckedAt: plugin.last_checked_at,
      checkError: plugin.check_error,
    };
  }

  private checkFor(fingerprint: string, files: readonly PluginFile[]): PluginCopyCheck {
    let check = this.checks.get(fingerprint);
    if (!check) this.checks.set(fingerprint, check = new PluginCopyCheck(join(this.dir, fingerprint), files));
    return check;
  }

  /** Remember what a check found. True when that is news. */
  private noteCheck(fingerprint: string, exact: boolean): boolean {
    if (this.checked.get(fingerprint) === exact) return false;
    this.checked.set(fingerprint, exact);
    return true;
  }

  private async checkCurrent(): Promise<boolean> {
    const rows = this.db.prepare("SELECT plugin_id, fingerprint FROM ui_plugin_versions WHERE status = 'current'").all() as unknown as VersionRow[];
    let news = false;
    for (const row of rows) {
      const { files } = this.read(row.plugin_id, "current", row.fingerprint);
      if (this.noteCheck(row.fingerprint, await this.checkFor(row.fingerprint, files).exact())) news = true;
    }
    return news;
  }

  private async tidy(): Promise<void> {
    const keep = new Set((this.db.prepare("SELECT DISTINCT fingerprint FROM ui_plugin_versions").all() as Array<{ fingerprint: string }>)
      .map((row) => row.fingerprint));
    for (const known of [this.contents, this.checks, this.checked]) for (const fingerprint of known.keys()) if (!keep.has(fingerprint)) known.delete(fingerprint);
    for (const id of this.looks.keys()) if (!this.exists(id)) this.looks.delete(id);
    // The rows are already right. A copy that cannot be deleted now is tried again next time.
    await deleteOtherCopies(this.dir, keep).catch((error: unknown) => {
      console.warn(`[plugins] could not delete an unused copy: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private announce(): void {
    for (const listener of this.listeners) listener();
  }

  private serially<T>(task: () => Promise<T>): Promise<T> {
    const run = this.work.then(task);
    this.work = run.catch(() => {});
    return run;
  }
}

/** How `after` differs from `before`, in the order of the paths. Both are sorted already. */
function changedFiles(before: readonly PluginFile[], after: readonly PluginFile[]): NonNullable<UiPluginView["changes"]> {
  const old = new Map(before.map((file) => [file.path, file.sha256]));
  const kept = new Set(after.map((file) => file.path));
  const files: UiPluginFileChange[] = [
    ...after.filter((file) => old.get(file.path) !== file.sha256).map(({ path }) => ({ path, change: old.has(path) ? "changed" as const : "added" as const })),
    ...before.filter((file) => !kept.has(file.path)).map(({ path }) => ({ path, change: "removed" as const })),
  ];
  return { files: files.sort((a, b) => a.path < b.path ? -1 : 1).slice(0, UI_PLUGIN_CHANGES_SHOWN), total: files.length };
}

let shared: UiPluginStore | null = null;
/** The daemon's one store. */
export function uiPluginStore(): UiPluginStore {
  return shared ??= new UiPluginStore();
}
