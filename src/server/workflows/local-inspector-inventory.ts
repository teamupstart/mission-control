// Only an active, verified lease can supply bytes. Neither comparison refs nor pathnames
// from the submission are used to locate a file on disk.
import { createHash } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { approvedPath } from "@shared/repository-policy.ts";
import { locateExecutable } from "../executables/locator.ts";
import { scrubCodeSecrets } from "../util/scrub-secrets.ts";
import { FULL_SHA } from "./commit-id.ts";
import type { RepositoryViewLease } from "./persona-workload/contracts.ts";
import { streamRepositoryGit } from "./persona-workload/git.ts";
import { sha256 } from "./repository-artifact/format.ts";
import { openObjectRoot, readLoose } from "./repository-artifact/object-source.ts";
import { chargePaths, expansionBudget, treeExpansionLimit } from "./repository-artifact/path-budget.ts";
import type { ReviewComparison } from "./review-comparison.ts";

export type Failure = "incompatible" | "enumeration" | "object" | "patch" | "quota" | "deadline" |
  "capacity" | "unsplittable" | "policy" | "redaction" | "binary" | "lfs" | "gitlink";
export type SnapshotCheck = "submission" | "digest_format" | "artifact_digest" | "view_digest" | "policy_version"
  | "missing_base" | "comparison_error" | "comparison_head" | "view_head" | "base_tip" | "tree_id" | "head_id"
  | "base_id" | "view_head_id" | "base_tip_id" | "id_width" | "merge_base" | "publication_tree"
  | "commit_body" | "commit_size" | "base_tree_id" | "base_tree" | "commit_tree" | "synthetic_parent" | "comparison_empty"
  | "blob_digest" | "blob_offset" | "blob_missing" | "synthetic_head" | "synthetic_read"
  | "commit_hash" | "blob_hash" | "commit_missing" | "object_missing";

export class InventoryGap extends Error {
  constructor(readonly reason: Failure, readonly entryId?: string, readonly check?: SnapshotCheck) { super(reason); }
}

export interface Subject {
  lease: RepositoryViewLease;
  submissionId: string;
  artifactDigest: string;
  comparison: ReviewComparison;
  reviewedCommit: string;
  publicationTree: string;
  /** Exact body from the pinned commit object if capture made a synthetic commit outside the lease. */
  snapshotCommit?: Buffer;
  signal: AbortSignal;
}

export interface Pair {
  id: string;
  path: string | null;
  status: "A" | "D" | "M" | "T";
  oldMode: string;
  newMode: string;
  oldId: string;
  newId: string;
}

export interface Core {
  entryId: string;
  /** Unchanged bytes before this edit, shared by both sides and all split pieces. */
  edit?: number;
  side: "old" | "new";
  start: number;
  end: number;
  line: number;
  lines: number;
  digest: string;
}
export interface Entry extends Pair {
  oldBytes: number | null;
  newBytes: number | null;
  oldDigest: string | null;
  newDigest: string | null;
  gap: Failure | null;
  /** A reviewer sees metadata or verified edits only. Never include this blob in a raw patch. */
  withheld?: "body" | "context";
  group: string;
  checks: string[];
  /** Search seeds only. All removed ranges still require caller and registration checks. */
  removedDeclarations: { name: string; offset: number; nameEnd?: number; window?: { start: number; end: number } }[];
  addedDeclarations?: { name: string; offset: number; nameEnd: number }[];
  /** Distinct declarations past the per-side mandatory seed cap, surfaced as advisory search hints. */
  overflowDeclarations?: { side: Core["side"]; name: string; offset: number; nameEnd: number }[];
  /** Count of additional distinct declarations omitted once overflowDeclarations reaches its cap. */
  omittedDeclarations?: number;
  /** Sealed-worktree matching-line counts for this entry's candidate search terms (capped at saturation). */
  searchHits?: Record<string, number>;
  ranges: Core[];
  replacement: boolean;
}

function verifyObject(type: string, id: string, data: Buffer) {
  if (createHash(id.length === 40 ? "sha1" : "sha256").update(type + " " + data.length + "\0")
    .update(data).digest("hex") !== id) throw new InventoryGap("object", undefined, type === "commit" ? "commit_hash" : "blob_hash");
  return data;
}

export function incompatible(check: SnapshotCheck, entryId?: string): never {
  throw new InventoryGap("incompatible", entryId, check);
}

// Only the sequence number is a storage key. Bind every field of the packed unit.
type NumberedUnit = { readonly n: number };
const unitDigest = (unit: NumberedUnit) => sha256(JSON.stringify(unit));

export function openInventory(subject: Subject) {
  const { lease } = subject;
  const { identity, descriptor: view } = lease;
  if (!identity.submissionId || identity.submissionId !== subject.submissionId) incompatible("submission");
  if (!/^[a-f0-9]{64}$/.test(identity.digest)) incompatible("digest_format");
  if (identity.digest !== subject.artifactDigest) incompatible("artifact_digest");
  if (view.snapshotDigest !== identity.digest) incompatible("view_digest");
  if (view.policyVersion !== 1) incompatible("policy_version");
  const directory = openSync(lease.objectDirectory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let root: number;
  try { root = openObjectRoot(directory); } finally { closeSync(directory); }
  // SQLite's anonymous temporary database spills metadata only. No persistent schema,
  // prompts or second copy of the blobs. Cap at 128 MiB and a 2 MiB page cache.
  try {
    const db = new DatabaseSync("");
    try {
      db.exec(`PRAGMA page_size=4096; PRAGMA max_page_count=32768; PRAGMA cache_size=-2048;
        PRAGMA journal_mode=OFF;
        CREATE TABLE paths(raw BLOB PRIMARY KEY, folded TEXT, oldMode TEXT, oldId TEXT, newMode TEXT, newId TEXT, status TEXT) WITHOUT ROWID;
        CREATE INDEX collision ON paths(folded);
        CREATE TABLE inventory(n INTEGER PRIMARY KEY, entry TEXT);
        CREATE TABLE units(n INTEGER PRIMARY KEY, digest TEXT);
        CREATE TABLE search_hits(query TEXT PRIMARY KEY, hits INTEGER) WITHOUT ROWID;`);
      const insert = db.prepare("INSERT INTO inventory(entry) VALUES(?)");
      const seed = db.prepare("INSERT OR IGNORE INTO search_hits(query, hits) VALUES(?, 0)");
      const terms = db.prepare("SELECT query, hits FROM search_hits WHERE query > ? ORDER BY query LIMIT 256");
      const addHits = db.prepare("UPDATE search_hits SET hits=hits+? WHERE query=?");
      const hits = db.prepare("SELECT hits FROM search_hits WHERE query=?");
      const update = db.prepare("UPDATE inventory SET entry=? WHERE n=?");
      const record = db.prepare("INSERT INTO units(n, digest) VALUES(?, ?)");
      const lookup = db.prepare("SELECT digest FROM units WHERE n=?");
      function* rows() {
        for (const row of db.prepare("SELECT n, entry FROM inventory ORDER BY n").iterate()) {
          const entry = JSON.parse(String(row.entry)) as Entry;
          yield {
            entry,
            save() {
              if (update.run(JSON.stringify(entry), Number(row.n)).changes !== 1)
                throw new InventoryGap("enumeration", entry.id);
            },
          };
        }
      }
      return {
        db,
        insert(entry: Entry) { insert.run(JSON.stringify(entry)); },
        rows,
        seedSearch(query: string) { seed.run(query); },
        *searches() {
          // Finish each page before updating counts. Updating a live SQLite
          // cursor's table can cause the same term to be visited again.
          let after = "";
          for (;;) {
            const page = terms.all(after);
            if (!page.length) return;
            for (const row of page) {
              after = String(row.query);
              yield { query: after, hits: Number(row.hits) };
            }
          }
        },
        addSearchHits(query: string, count: number) { addHits.run(count, query); },
        searchHits(query: string) { return Number(hits.get(query)?.hits ?? 0); },
        *entries() { for (const { entry } of rows()) yield entry; },
        recordUnit(unit: NumberedUnit) {
          const digest = unitDigest(unit);
          record.run(unit.n, digest);
          return digest;
        },
        matchesUnit(unit: NumberedUnit) {
          return lookup.get(unit.n)?.digest === unitDigest(unit);
        },
        close() { db.close(); closeSync(root); },
        async read(type: "blob" | "commit", id: string, signal: AbortSignal) {
          const result = await readLoose(root, id, type, false, signal);
          if (!result) throw new InventoryGap("object", undefined, type === "commit" ? "commit_missing" : "object_missing");
          return verifyObject(type, id, result.data);
        },
      };
    } catch (error) { db.close(); throw error; }
  } catch (error) { closeSync(root); throw error; }
}
export type Inventory = ReturnType<typeof openInventory>;

export function nulRecords(accept: (record: Buffer) => void) {
  const record = Buffer.allocUnsafe(64 * 1024);
  let length = 0;
  return {
    feed(chunk: Buffer) {
      for (let start = 0; start < chunk.length;) {
        const end = chunk.indexOf(0, start);
        const size = (end < 0 ? chunk.length : end) - start;
        if (length + size > record.length) throw new InventoryGap("quota");
        chunk.copy(record, length, start, start + size);
        length += size;
        if (end < 0) break;
        if (!length) throw new InventoryGap("enumeration");
        accept(record.subarray(0, length));
        length = 0;
        start = end + 1;
      }
    },
    finish() { if (length) throw new InventoryGap("enumeration"); },
  };
}

const diffFlags = ["--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative",
  "--submodule=short", "--ignore-submodules=none"];

export async function enumerate(subject: Subject, store: Inventory) {
  const { lease, comparison, publicationTree: tree, reviewedCommit: head, signal } = subject;
  const view = lease.descriptor;
  const base = comparison.mergeBase;
  if (!base) incompatible("missing_base");
  if (comparison.error) incompatible("comparison_error");
  if (comparison.head !== head) incompatible("comparison_head");
  if (!view.head) incompatible("view_head");
  if (!comparison.baseTip) incompatible("base_tip");
  if (!FULL_SHA.test(tree)) incompatible("tree_id");
  if (!FULL_SHA.test(head)) incompatible("head_id");
  if (!FULL_SHA.test(base)) incompatible("base_id");
  if (!FULL_SHA.test(view.head)) incompatible("view_head_id");
  if (!FULL_SHA.test(comparison.baseTip)) incompatible("base_tip_id");
  if ([head, base, view.head, comparison.baseTip].some(id => id.length !== tree.length)) incompatible("id_width");
  if (view.base !== base) incompatible("merge_base");
  if (view.worktreeTree !== tree && view.worktreeDiffTree !== tree) incompatible("publication_tree");
  const baseBody = await store.read("commit", base, signal);
  const oldTree = baseBody.toString("latin1", 5, 5 + tree.length);
  const synthetic = head !== view.head;
  const commit = synthetic ? subject.snapshotCommit : await store.read("commit", head, signal);
  if (!commit) incompatible("commit_body");
  if (synthetic && commit.length > 1 << 20) incompatible("commit_size");
  if (!FULL_SHA.test(oldTree)) incompatible("base_tree_id");
  if (!baseBody.subarray(0, 6 + tree.length).equals(Buffer.from("tree " + oldTree + "\n"))) incompatible("base_tree");
  if (!commit.subarray(0, 6 + tree.length).equals(Buffer.from("tree " + tree + "\n"))) incompatible("commit_tree");
  if (synthetic && !commit.toString("latin1", 6 + tree.length, 80 + tree.length).startsWith("parent " + view.head + "\n"))
    incompatible("synthetic_parent");
  if (comparison.empty !== (tree === oldTree)) incompatible("comparison_empty");
  if (synthetic) verifyObject("commit", head, commit);

  const git = await locateExecutable("git");
  if (!git) throw new InventoryGap("enumeration");
  const run = async (args: string[], max: number, consume: (chunk: Buffer) => void) => {
    try {
      await streamRepositoryGit(git.path, lease.objectDirectory, args, signal, 30_000, max, consume);
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") throw new InventoryGap("deadline");
      throw error;
    }
  };
  const { db } = store;
  const empty = "0".repeat(tree.length);
  const valid = (id: string) => FULL_SHA.test(id) && id.length === tree.length && id !== empty;
  for (const side of ["old", "new"]) {
    const insert = db.prepare(`INSERT INTO paths(raw,folded,${side}Mode,${side}Id) VALUES(?,?,?,?)
      ON CONFLICT(raw) DO UPDATE SET ${side}Mode=excluded.${side}Mode, ${side}Id=excluded.${side}Id WHERE ${side}Id IS NULL`);
    const budget = expansionBudget();
    const records = nulRecords(row => {
      const tab = row.indexOf(9);
      const match = /^(100644|100755|120000|160000|040000) (blob|commit|tree) ([a-f0-9]+)$/.exec(row.toString("latin1", 0, tab));
      if (tab < 0 || tab + 1 === row.length || !match || !valid(match[3]!) ||
          match[2] !== (match[1] === "160000" ? "commit" : match[1] === "040000" ? "tree" : "blob"))
        throw new InventoryGap("enumeration");
      const raw = row.subarray(tab + 1);
      if (!chargePaths(budget, raw.length)) throw new InventoryGap("quota");
      if (match[2] === "tree") return;
      const folded = sha256(raw.toString().normalize("NFKC").toLowerCase());
      if (!insert.run(raw, folded, match[1]!, match[3]!).changes) throw new InventoryGap("enumeration");
    });
    await run(["ls-tree", "-rtz", side === "old" ? oldTree : tree], 96 << 20, records.feed);
    records.finish();
  }
  // A raw record must consume exactly one independently walked difference.
  const take = db.prepare(`UPDATE paths SET status=? WHERE raw=? AND status IS NULL
    AND coalesce(oldMode,'000000')=? AND coalesce(newMode,'000000')=?
    AND coalesce(oldId,?)=? AND coalesce(newId,?)=? AND (oldId IS NOT newId OR oldMode IS NOT newMode)`);
  let header: RegExpExecArray | null = null, count = 0;
  const records = nulRecords(row => {
    if (!header) {
      header = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]+) ([a-f0-9]+) ([ADMT])$/.exec(row.toString("latin1"));
      if (!header) throw new InventoryGap("enumeration");
      return;
    }
    const [, oldMode, newMode, oldId, newId, status] = header;
    if (++count > 2 * treeExpansionLimit.entries) throw new InventoryGap("quota");
    if (status !== (oldId === empty ? "A" : newId === empty ? "D" : oldMode!.slice(0, 2) !== newMode!.slice(0, 2) ? "T" : "M") ||
        !take.run(status!, row, oldMode!, newMode!, empty, oldId!, empty, newId!).changes) throw new InventoryGap("enumeration");
    header = null;
  });
  await run(["diff", "--raw", "--no-abbrev", "-z", ...diffFlags, oldTree, tree, "--"], 200 << 20, records.feed);
  records.finish();
  if (header || comparison.empty !== (count === 0) ||
      db.prepare("SELECT 1 FROM paths WHERE status IS NULL AND (oldId IS NOT newId OR oldMode IS NOT newMode)").get())
    throw new InventoryGap("enumeration");

  function* pairs(): Generator<Pair> {
    for (const row of db.prepare(`SELECT *, EXISTS(SELECT 1 FROM paths q WHERE q.folded=p.folded AND q.raw<>p.raw) AS ambiguous
      FROM paths p WHERE status IS NOT NULL ORDER BY raw`).iterate()) {
      const raw = Buffer.from(row.raw as Uint8Array);
      const path = raw.toString();
      const fields = { oldMode: String(row.oldMode ?? "000000"), newMode: String(row.newMode ?? "000000"),
        oldId: String(row.oldId ?? empty), newId: String(row.newId ?? empty), status: row.status as Pair["status"] };
      const id = sha256(JSON.stringify([raw.toString("hex"), fields]));
      const safe = !row.ambiguous && Buffer.from(path).equals(raw) && approvedPath(path) && approvedPath(path.normalize("NFKC"))
        && !/[<>]/.test(path) && scrubCodeSecrets(path) === path;
      yield { ...fields, id, path: safe ? path : null };
    }
  }
  return { pairs, count, oldTree, tree, run, diffFlags };
}
