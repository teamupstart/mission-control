import {
  chmodSync, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { WorkflowRepositoryArtifactService } from "../../src/server/workflows/repository-artifact/service.ts";
import type { fixture } from "./repository-artifact-fixture.ts";

type Fixture = ReturnType<typeof fixture>;

/** A service with no in-memory state from the previous one, like a daemon after a reboot. */
export function restartedService(f: Fixture) {
  WorkflowRepositoryArtifactService["services"].delete(realpathSync(f.root));
  const service = WorkflowRepositoryArtifactService.forRoot(f.store, f.root);
  service.setActiveRequestLookup(f.lookup);
  return service;
}

/** Rewrite every record under `root` as if it had been written while the volume had another
 * device number. Inodes, creation times and contents of the recorded entries stay the same,
 * which is what a reboot leaves behind. Returns the number the records now carry. */
export function renumberStoredDevice(db: DatabaseSync, root: string) {
  const current = String(lstatSync(root, { bigint: true }).dev);
  const recorded = String(BigInt(current) + 7n);
  renumberDatabase(db, current, recorded);
  const replaced = new Map<string, string>();
  // A key is <device>.<inode>. In names it follows a separator or one journal prefix letter.
  const key = new RegExp(`(^[diapx]?|[./-])${current}\\.(\\d+)`, "g");
  const rewrite = (text: string) => text.replace(key, (_match, before: string, inode: string) =>
    `${before}${recorded}.${replaced.get(inode) ?? inode}`);

  const relink = (directory: string, name: string) => {
    const path = join(directory, name), target = rewrite(readlinkSync(path));
    // Hold the old link until its successor exists so the filesystem cannot reuse its inode.
    const inode = String(lstatSync(path, { bigint: true }).ino), next = join(directory, "renumbering");
    symlinkSync(target, next);
    replaced.set(inode, String(lstatSync(next, { bigint: true }).ino));
    unlinkSync(path);
    renameSync(next, join(directory, rewrite(name)));
  };
  // Inventory pages name their predecessor's inode, and the observed record names the last page.
  const order = (name: string) => name.startsWith("members.") ? Number(name.slice(8)) : name === "observed" ? 1e6 : 1e7;
  const journal = (directory: string) => {
    const mode = lstatSync(directory).mode & 0o777;
    chmodSync(directory, 0o700);
    const names = readdirSync(directory);
    for (const name of names) if (lstatSync(join(directory, name)).isDirectory()) journal(join(directory, name));
    for (const name of names.sort((a, b) => order(a) - order(b))) {
      const path = join(directory, name), stat = lstatSync(path);
      if (stat.isSymbolicLink()) relink(directory, name);
      else if (rewrite(name) !== name) renameSync(path, join(directory, rewrite(name)));
    }
    chmodSync(directory, mode);
  };
  const work = join(root, ".repository-cleanup", "entries");
  if (existsSync(work)) journal(work);

  const marker = (path: string) => {
    // Rewrite in place. The marker's inode and hard links are part of its identity.
    const text = readFileSync(path, "utf8");
    if (text) writeFileSync(path, text.replaceAll(`"dev":"${current}"`, `"dev":"${recorded}"`)
      .replaceAll(`"device":"${current}"`, `"device":"${recorded}"`));
  };
  for (const kind of ["pending", "leases"]) {
    const directory = join(root, kind);
    if (!existsSync(directory)) continue;
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (lstatSync(path).isDirectory()) {
        if (existsSync(join(path, "owner.json"))) marker(join(path, "owner.json"));
        if (readdirSync(path).includes("rollback-source")) relink(path, "rollback-source");
      } else marker(path);
      if (rewrite(name) !== name) renameSync(path, join(directory, rewrite(name)));
    }
  }
  return recorded;
}

function renumberDatabase(db: DatabaseSync, current: string, recorded: string) {
  db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=? WHERE published_device=?").run(recorded, current);
  db.prepare("UPDATE workflow_repository_digest_removals SET device=? WHERE device=?").run(recorded, current);
  const colon = new RegExp(`(^|/)${current}:`, "g");
  for (const row of db.prepare("SELECT id,transit_guard FROM workflow_repository_digest_removals WHERE transit_guard IS NOT NULL").all()) {
    db.prepare("UPDATE workflow_repository_digest_removals SET transit_guard=? WHERE id=?")
      .run(String(row.transit_guard).replace(colon, `$1${recorded}:`), row.id!);
  }
  for (const row of db.prepare("SELECT removal_id,inventory_json FROM workflow_repository_removal_files").all()) {
    db.prepare("UPDATE workflow_repository_removal_files SET inventory_json=? WHERE removal_id=?")
      .run(String(row.inventory_json).replaceAll(`"identity":"${current}:`, `"identity":"${recorded}:`), row.removal_id!);
  }
}
