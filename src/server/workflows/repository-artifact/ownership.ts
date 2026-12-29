import { randomUUID } from "node:crypto";
import { z } from "zod";
import { RepositoryViewFieldsSchema } from "@shared/repository-access.ts";
import type { RemovalFile } from "../../plans/native.ts";
import type { WorkflowStore } from "../store.ts";
import { workflowErrorCode, workflowLog } from "../log.ts";
import { digestSchema, oid, publishedFilename, sha256, type Manifest, unavailable } from "./format.ts";

const metadata = RepositoryViewFieldsSchema.omit({
  snapshotDigest: true,
  objectView: true,
  worktree: true,
  index: true,
}).extend({
  repository: digestSchema,
  pathsDigest: digestSchema,
  objectCount: z.int().nonnegative(),
  fileCount: z.int().positive(),
  byteCount: z.int().nonnegative(),
  allowed: z.int().nonnegative(),
  denied: z.int().nonnegative(),
});
export function summarize(m: Manifest) {
  const { worktree: _w, index: _i, ...view } = m.view;
  const allowed = m.paths.filter((p) => p.allowed).length;
  return metadata.parse({
    ...view,
    repository: m.repository,
    pathsDigest: sha256(JSON.stringify(m.paths)),
    objectCount: m.objects.length,
    fileCount: m.objects.length + 1,
    byteCount: m.objects.reduce(
      (s, o) => s + o.size + o.type.length + String(o.size).length + 2,
      Buffer.byteLength(JSON.stringify(m)),
    ),
    allowed,
    denied: m.paths.length - allowed,
  });
}
const artifact = z.strictObject({
  digest: digestSchema,
  locator: z.string(),
  state: z.enum(["creating", "ready", "cleanup_pending", "failed"]),
  created_at: z.int(),
  verification_error: z.string().nullable(),
  verified_at: z.int().nullable(),
  cleanup_requested_at: z.int().nullable(),
  cleanup_attempted_at: z.int().nullable(),
  cleanup_error: z.string().nullable(),
  metadata_json: z.string().transform((v) => metadata.parse(JSON.parse(v))),
});
const fileInventory = z.array(z.object({ name: z.string().refine(publishedFilename), identity: z.string().min(1) }));
const removalFileRecord = z.object({
  phase: z.enum(["reserved", "moving", "staged"]),
  inventory_json: z.string(),
  verified: z.union([z.literal(0), z.literal(1)]),
});
const removal = z.object({
  id: z.uuid(),
  digest: digestSchema,
  device: z.string().nullable(),
  inode: z.string().nullable(),
  detached: z.number().int(),
  directory_removed: z.number().int(),
  receipt_inode: z.string().nullable(),
  transit_guard: z.string().nullable(),
  transit_revision: z.int(),
  superseded: z.number().int(),
  quarantined: z.number().int(),
  byte_count: z.int().nonnegative(),
  rollback_nonce: z.uuid().nullable(),
  rollback_entry: z.enum(["previous", "artifact"]),
  rollback_phase: z.enum(["reserved", "ready", "synced", "adopted"]),
});
export type DigestRemoval = z.infer<typeof removal>;
type DirectoryIdentity = { dev: bigint; ino: bigint };
type PriorPublication = { installedAtMissingName: boolean; rollback?: DirectoryIdentity };
const claim = z.strictObject({
  submission_id: z.string(),
  digest: digestSchema,
  state: z.enum(["provisional", "active", "release_pending", "released"]),
  created_at: z.int(),
  activated_at: z.int().nullable(),
  released_at: z.int().nullable(),
});
const artifactDomain = artifact.transform((row) => ({
  ...row.metadata_json,
  digest: row.digest,
  locator: row.locator,
  state: row.state,
  createdAt: row.created_at,
  verifiedAt: row.verified_at,
  verificationError: row.verification_error,
  cleanupRequestedAt: row.cleanup_requested_at,
  cleanupAttemptedAt: row.cleanup_attempted_at,
  cleanupError: row.cleanup_error,
}));
export type WorkflowRepositoryArtifact = z.infer<typeof artifactDomain>;
export type WorkflowRepositorySnapshotClaim = z.infer<typeof claim>;
export type WorkflowRepositorySnapshot = {
  submissionId: string;
  digest: string;
  locator: string;
  artifact: WorkflowRepositoryArtifact;
  claim: WorkflowRepositorySnapshotClaim;
};
export const locatorFor = (digest: string) => `repository-v1-${digestSchema.parse(digest)}`;

/** Move a recorded `<device>:<inode>...` identity to the store's current device. */
const onDevice = (identity: string, device: string) => identity.replace(/^\d+(?=:)/, device);

export class RepositoryOwnership {
  private device?: string;
  /** Failure codes already logged for each snapshot by this daemon. */
  private readonly reported = new Map<string, Set<string>>();
  constructor(private store: WorkflowStore) {}

  /** A volume keeps its inodes across a reboot, but macOS can give it another device
   * number. Every recorded directory and file was on the store's own volume, because
   * publication and removal only rename. Reading those records on the store's current
   * device keeps the inode check and still refuses an entry on any other disk. */
  adoptDevice(device: string) {
    if (this.device === device) return;
    this.store.transact(db => {
      // Recapturing a snapshot after a reboot used to charge its own directory as a
      // displaced generation. The published record already accounts for that inode.
      const duplicates = db.prepare(`DELETE FROM workflow_repository_digest_removals AS r
        WHERE superseded=1 AND detached=0 AND directory_removed=0 AND quarantined=0
          AND rollback_nonce IS NULL AND transit_guard IS NULL AND transit_revision=0
          AND NOT EXISTS (SELECT 1 FROM workflow_repository_removal_files f WHERE f.removal_id=r.id)
          AND EXISTS (SELECT 1 FROM workflow_repository_manifest_objects m
            WHERE m.digest=r.digest AND m.published_inode=r.inode AND m.published_device!=r.device)
        RETURNING digest`).all();
      for (const row of duplicates) this.forgetUnusedManifest(String(row.digest));
      db.prepare(`UPDATE workflow_repository_manifest_objects SET published_device=?
        WHERE published_device!=? AND published_inode IS NOT NULL`).run(device, device);
      db.prepare("UPDATE workflow_repository_digest_removals SET device=? WHERE device!=? AND inode IS NOT NULL").run(device, device);
      for (const row of db.prepare("SELECT id,transit_guard FROM workflow_repository_digest_removals WHERE transit_guard IS NOT NULL").all()) {
        const guard = String(row.transit_guard).split("/").map(part => onDevice(part, device)).join("/");
        db.prepare("UPDATE workflow_repository_digest_removals SET transit_guard=? WHERE id=?").run(guard, row.id!);
      }
      for (const row of db.prepare("SELECT removal_id,inventory_json FROM workflow_repository_removal_files").all()) {
        let files: RemovalFile[];
        // An unreadable inventory fails its own removal. It must not stop every other cleanup.
        try { files = fileInventory.parse(JSON.parse(String(row.inventory_json))); } catch { continue; }
        files = files.map(file => ({ ...file, identity: onDevice(file.identity, device) }));
        db.prepare("UPDATE workflow_repository_removal_files SET inventory_json=? WHERE removal_id=?")
          .run(JSON.stringify(files), row.removal_id!);
      }
    });
    this.device = device;
  }
  recordLocalLease(workloadId: string, leaseId: string, nonce: string) {
    this.store.transact(db => {
      if (!db.prepare("SELECT 1 FROM workflow_repository_local_owners WHERE workload_id=?").get(workloadId)) return;
      if (!db.prepare("UPDATE workflow_repository_local_owners SET lease_id=?, lease_nonce=? WHERE workload_id=? AND lease_id IS NULL")
        .run(leaseId, nonce, workloadId).changes) unavailable();
    });
  }
  localLease(leaseId: string) {
    return this.store.transact(db => db.prepare("SELECT group_pid, lease_nonce, lease_cleanup_claimed, lease_deleted FROM workflow_repository_local_owners WHERE lease_id=?").get(leaseId));
  }
  outstandingLocalLeases() {
    return this.store.transact(db => db.prepare(
      "SELECT lease_id FROM workflow_repository_local_owners WHERE lease_id IS NOT NULL AND lease_deleted=0",
    ).all().map(row => String(row.lease_id)));
  }
  claimLeaseCleanup(id: string, nonce: string) {
    this.store.transact(db => {
      // The provider records its group under the inverse condition before opening its launch gate.
      if (!db.prepare(`UPDATE workflow_repository_local_owners SET lease_cleanup_claimed=1
        WHERE lease_id=? AND lease_nonce=? AND group_pid IS NULL AND lease_deleted=0`).run(id, nonce).changes) unavailable();
    });
  }
  confirmLeaseDeletion(id: string, nonce: string) {
    this.store.transact(db => {
      if (!db.prepare(`UPDATE workflow_repository_local_owners SET lease_deleted=1
        WHERE lease_id=? AND lease_nonce=? AND group_pid IS NULL AND lease_cleanup_claimed=1`).run(id, nonce).changes) unavailable();
    });
  }
  attach(submissionId: string, digest: string, manifest: Manifest, publish: () => DirectoryIdentity, prior: PriorPublication) {
    return this.store.transact((db) => {
      if (
        !db.prepare("SELECT 1 FROM workflow_submissions WHERE id=? AND status='capturing'").get(submissionId)
      )
        unavailable();
      const now = Date.now(),
        locator = locatorFor(digest);
      const alreadyTracked = this.hasArtifact(digest);
      // Startup can release a pre-activation claim while another holder keeps its
      // digest alive. Retire that record before restoring readiness on the new claim.
      db.prepare("DELETE FROM workflow_repository_snapshot_claims WHERE submission_id=? AND state='released'")
        .run(submissionId);
      db.prepare(
        `INSERT INTO workflow_repository_artifacts
        (digest,locator,state,metadata_json,created_at,verified_at) VALUES(?,?,'ready',?,?,?)
        ON CONFLICT(digest) DO UPDATE SET state='ready', verified_at=excluded.verified_at,
          cleanup_requested_at=NULL, cleanup_attempted_at=NULL, cleanup_error=NULL, verification_error=NULL`,
      ).run(digest, locator, JSON.stringify(summarize(manifest)), now, now);
      const previous = db
        .prepare("SELECT * FROM workflow_repository_snapshot_claims WHERE submission_id=?")
        .get(submissionId);
      if (previous) {
        if (previous.digest !== digest || previous.state !== "provisional") unavailable();
      } else
        db.prepare(
          `INSERT INTO workflow_repository_snapshot_claims(submission_id,digest,state,created_at)
        VALUES(?,?,'provisional',?)`,
        ).run(submissionId, digest, now);
      // Publication takes its own byte charge. The old directory remains charged to
      // its removal until its last unlink and parent sync are durable.
      this.recordPublication(digest, manifest, publish(), alreadyTracked ? prior : undefined);
      return { submissionId, digest, locator };
    });
  }
  active(submissionId: string): WorkflowRepositorySnapshot | null {
    return this.store.transact((db) => {
      const c = db
        .prepare("SELECT * FROM workflow_repository_snapshot_claims WHERE submission_id=? AND state='active'")
        .get(submissionId);
      if (!c) return null;
      const a = db
        .prepare("SELECT * FROM workflow_repository_artifacts WHERE digest=? AND state='ready'")
        .get(c.digest!);
      if (!a) return null;
      const ready = artifactDomain.parse(a);
      return {
        submissionId,
        digest: ready.digest,
        locator: ready.locator,
        artifact: ready,
        claim: claim.parse(c),
      };
    });
  }
  release(submissionId: string) {
    return this.store.transact((db) =>
      db
        .prepare(
          `UPDATE workflow_repository_snapshot_claims SET state='released', released_at=?
      WHERE submission_id=? AND state!='released' RETURNING digest`,
        )
        .get(Date.now(), submissionId)?.digest,
    );
  }
  recoverProvisional() {
    this.store.transact((db) =>
      db
        .prepare(
          `UPDATE workflow_repository_snapshot_claims SET state='released',
      released_at=? WHERE state='release_pending' OR (state='provisional' AND NOT EXISTS
        (SELECT 1 FROM workflow_submissions s JOIN workflow_runs r ON r.id=s.run_id WHERE s.id=submission_id
          AND (s.status='waiting_for_evidence_readiness' OR (s.status='failed' AND r.current_phase='evidence_reconciliation_error')
               OR EXISTS (SELECT 1 FROM workflow_submissions child WHERE child.parent_submission_id=s.id AND child.refinement_reason='evidence_recovery'
                 AND (child.status='capturing' OR (child.status='failed' AND r.status='blocked' AND r.current_phase='capture_interrupted'))))))`,
        )
        .run(Date.now()),
    );
  }
  queueUnclaimed() {
    this.store.transact((db) =>
      db
        .prepare(
          `UPDATE workflow_repository_artifacts SET state='cleanup_pending',
      cleanup_requested_at=? WHERE state!='cleanup_pending' AND NOT EXISTS
      (SELECT 1 FROM workflow_repository_snapshot_claims c WHERE c.digest=workflow_repository_artifacts.digest
       AND c.state!='released')`,
        )
        .run(Date.now()),
    );
  }
  recoverUnusedClaims() {
    const runs = this.store.transact(db => db.prepare(`SELECT DISTINCT s.run_id FROM workflow_submissions s
      JOIN workflow_repository_snapshot_claims c ON c.submission_id=s.id WHERE c.state!='released'`).all());
    for (const row of runs) this.store.releaseUnusedRepositoryClaims(String(row.run_id));
  }
  canRemove(digest: string) {
    return this.store.transact(db => Boolean(db.prepare(`SELECT 1 FROM workflow_repository_artifacts
      WHERE digest=? AND state='cleanup_pending' AND NOT EXISTS (
        SELECT 1 FROM workflow_repository_snapshot_claims WHERE digest=? AND state!='released'
      ) AND NOT EXISTS (
        SELECT 1 FROM workflow_repository_local_owners o JOIN workflow_repository_workloads w ON w.id=o.workload_id
        WHERE w.digest=? AND o.lease_id IS NOT NULL AND o.lease_deleted=0
      )`).get(digest, digest, digest)));
  }
  currentRemoval(digest: string) {
    const row = this.store.transact(db => db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=? AND superseded=0").get(digest));
    return row ? removal.parse(row) : null;
  }
  removalById(id: string) {
    const row = this.store.transact(db => db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE id=?").get(id));
    return row ? removal.parse(row) : null;
  }
  removals() {
    return this.store.transact(db => db.prepare("SELECT * FROM workflow_repository_digest_removals").all().map(row => removal.parse(row)));
  }
  recordPublication(digest: string, manifest: Manifest, published: DirectoryIdentity, prior?: PriorPublication) {
    this.store.transact(db => {
      const reserved = db.prepare("UPDATE workflow_repository_digest_removals SET superseded=1 WHERE digest=? AND superseded=0").run(digest);
      if (prior && !reserved.changes) {
        // A verified copy can already be at the published name. Only a rollback
        // directory matching the old identity accounts for that generation.
        // Legacy rows without an inode need evidence of a missing publication.
        db.prepare(`INSERT INTO workflow_repository_digest_removals(id,digest,device,inode,byte_count,superseded,cleanup_error,cleanup_attempted_at)
          SELECT ?,a.digest,m.published_device,m.published_inode,json_extract(a.metadata_json,'$.byteCount'),1,'deletion_failed',?
          FROM workflow_repository_artifacts a LEFT JOIN workflow_repository_manifest_objects m ON m.digest=a.digest
          WHERE a.digest=? AND NOT EXISTS (
            SELECT 1 FROM workflow_repository_digest_removals charge
            WHERE charge.digest=a.digest AND charge.device=m.published_device AND charge.inode=m.published_inode
              AND charge.byte_count>0 AND charge.directory_removed=0
          ) AND (
            (m.published_inode IS NULL AND ?) OR
            (m.published_inode IS NOT NULL AND (m.published_device IS NOT ? OR m.published_inode IS NOT ?)
              AND (m.published_device IS NOT ? OR m.published_inode IS NOT ?)))`)
          .run(randomUUID(), Date.now(), digest, Number(prior.installedAtMissingName && !prior.rollback),
            String(published.dev), String(published.ino), prior.rollback?.dev.toString() ?? null, prior.rollback?.ino.toString() ?? null);
      }
      this.recordManifestObjects(digest, manifest, published);
      this.adoptAbandonedPublication(digest, published);
    });
  }
  /** Transfer a reservation to the verified publication in the claim transaction.
   * Keep the allocation marker so its pending slot is still protected on replay.
   * A confirmed removal leaves the old manifest identity until cleanup finishes
   * or a new publication supersedes it. The filesystem can reuse that inode first. */
  adoptAbandonedPublication(digest: string, published: DirectoryIdentity) {
    return this.store.transact(db => db.prepare(`UPDATE workflow_repository_digest_removals
      SET rollback_phase='adopted', byte_count=0, cleanup_error=NULL, cleanup_attempted_at=NULL
      WHERE digest=? AND device=? AND inode=? AND rollback_entry='artifact' AND rollback_nonce IS NOT NULL
        AND rollback_phase='reserved' AND transit_guard IS NULL AND directory_removed=0 AND EXISTS (
          SELECT 1 FROM workflow_repository_manifest_objects m JOIN workflow_repository_artifacts a ON a.digest=m.digest
          WHERE m.digest=workflow_repository_digest_removals.digest AND m.published_device=workflow_repository_digest_removals.device
            AND m.published_inode=workflow_repository_digest_removals.inode
            AND NOT EXISTS (
              SELECT 1 FROM workflow_repository_digest_removals retired
              WHERE retired.digest=m.digest AND retired.superseded=0 AND retired.directory_removed=1
                AND retired.device=m.published_device AND retired.inode=m.published_inode
            ))`)
      .run(digest, String(published.dev), String(published.ino)).changes > 0);
  }
  private recordManifestObjects(digest: string, manifest: Manifest, published?: DirectoryIdentity) {
    const hashes = manifest.objects.map(o => [o.id, o.sha256]);
    this.store.transact(db => db.prepare(`INSERT INTO workflow_repository_manifest_objects(digest,object_hashes_json,published_device,published_inode)
      SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM workflow_repository_artifacts WHERE digest=?)
        OR EXISTS (SELECT 1 FROM workflow_repository_digest_removals WHERE digest=?)
      ON CONFLICT(digest) DO UPDATE SET published_device=excluded.published_device,published_inode=excluded.published_inode
      WHERE excluded.published_inode IS NOT NULL`).run(digest, JSON.stringify(hashes),
        published?.dev.toString() ?? null, published?.ino.toString() ?? null, digest, digest));
  }
  removalFileLimit(digest: string): number | undefined {
    const row = this.store.transact(db => db.prepare(`SELECT json_extract(metadata_json,'$.fileCount') AS count
      FROM workflow_repository_artifacts WHERE digest=? UNION ALL SELECT json_array_length(object_hashes_json)+1
      FROM workflow_repository_manifest_objects WHERE digest=? LIMIT 1`).get(digest, digest));
    return row ? z.int().positive().parse(row.count) : undefined;
  }
  async removalFileHashes(digest: string, files: RemovalFile[], loadManifest: () => Promise<Manifest>) {
    if (!files.length) return [];
    const row = this.store.transact(db => db.prepare("SELECT object_hashes_json FROM workflow_repository_manifest_objects WHERE digest=?").get(digest));
    let hashes: Map<string, string>;
    if (row) {
      hashes = new Map(z.array(z.tuple([oid, digestSchema])).parse(JSON.parse(String(row.object_hashes_json))));
    } else {
      const manifest = await loadManifest();
      hashes = new Map(manifest.objects.map(object => [object.id, object.sha256]));
      this.recordManifestObjects(digest, manifest);
    }
    hashes.set("manifest.json", digest);
    return files.map(file => ({ file, hash: hashes.get(file.name) ?? unavailable() }));
  }
  private forgetUnusedManifest(digest: string) {
    this.store.transact(db => db.prepare(`DELETE FROM workflow_repository_manifest_objects WHERE digest=?
      AND NOT EXISTS (SELECT 1 FROM workflow_repository_artifacts WHERE digest=?)
      AND NOT EXISTS (SELECT 1 FROM workflow_repository_digest_removals WHERE digest=?)`).run(digest, digest, digest));
  }
  /** Whether this directory is the recorded publication. A digest without a recorded identity has nothing to compare. */
  checkPublished(digest: string, identity: DirectoryIdentity) {
    const published = this.store.transact(db =>
      db.prepare("SELECT published_device,published_inode FROM workflow_repository_manifest_objects WHERE digest=?").get(digest));
    if (published?.published_inode != null
      && (String(identity.dev) !== published.published_device || String(identity.ino) !== published.published_inode)) unavailable();
  }
  reserveRemoval(digest: string, identity: DirectoryIdentity | undefined, files: RemovalFile[] | undefined) {
    return this.store.transact(db => {
      if (!this.canRemove(digest)) return null;
      // Commit the directory identity before rename so restart can replay either side.
      const published = db.prepare("SELECT published_device,published_inode FROM workflow_repository_manifest_objects WHERE digest=?").get(digest);
      const device = identity?.dev.toString() ?? published?.published_device ?? null;
      const inode = identity?.ino.toString() ?? published?.published_inode ?? null;
      if (inode === null) unavailable();
      if (published?.published_inode != null && (device !== published.published_device || inode !== published.published_inode)) unavailable();
      const row = db.prepare(`INSERT INTO workflow_repository_digest_removals(id,digest,device,inode,byte_count)
        SELECT ?,digest,?,?,json_extract(metadata_json,'$.byteCount') FROM workflow_repository_artifacts
        WHERE digest=? RETURNING *`).get(randomUUID(), device, inode, digest);
      const ticket = removal.parse(row);
      if (files) this.recordRemovalFiles(ticket.id, files, true);
      return ticket;
    });
  }
  /** An unclaimed publication without a recorded identity or removal journal has no
   * evidence that tells deletion from displacement once its name is absent. Keep the row
   * and its byte charge, and record the observation once so later sweeps stay quiet.
   * Returns null when another owner or record can still settle the digest. */
  recordMissingPublication(digest: string) {
    return this.store.transact(db => {
      if (!this.canRemove(digest)) return null;
      if (db.prepare("SELECT 1 FROM workflow_repository_digest_removals WHERE digest=?").get(digest)) return null;
      if (db.prepare("SELECT 1 FROM workflow_repository_manifest_objects WHERE digest=? AND (published_device IS NOT NULL OR published_inode IS NOT NULL)")
        .get(digest)) return null;
      return db.prepare(`UPDATE workflow_repository_artifacts SET cleanup_error='publication_missing', cleanup_attempted_at=?
        WHERE digest=? AND state='cleanup_pending' AND cleanup_error IS NOT 'publication_missing'`).run(Date.now(), digest).changes > 0;
    });
  }
  quarantineBytes() {
    return this.store.transact(db => Number(db.prepare(`SELECT coalesce(sum(byte_count),0) AS bytes
      FROM workflow_repository_digest_removals WHERE quarantined=1`).get()!.bytes));
  }
  reserveCorruptPublication(digest: string, identity: DirectoryIdentity, bytes: number, verifiedManifest: boolean,
    beforeCommit: (bytes: number) => void) {
    return this.store.transact(db => {
      const ticket = removal.parse(db.prepare(`INSERT INTO workflow_repository_digest_removals
      (id,digest,device,inode,byte_count,quarantined,cleanup_error)
      SELECT ?,a.digest,?,?,max(?,json_extract(a.metadata_json,'$.byteCount')),1,'deletion_failed'
      FROM workflow_repository_artifacts a LEFT JOIN workflow_repository_manifest_objects m ON m.digest=a.digest
      WHERE a.digest=? AND ((m.published_inode IS NULL AND ?) OR (m.published_device=? AND m.published_inode=?)) RETURNING *`)
        .get(randomUUID(), String(identity.dev), String(identity.ino), bytes, digest, Number(verifiedManifest), String(identity.dev), String(identity.ino)));
      beforeCommit(ticket.byte_count);
      return ticket;
    });
  }
  reserveCandidateDisposal(id: string, nonce: string, digest: string, dir: DirectoryIdentity, bytes: number) {
    // The payload is already private to this allocation. It needs no publication
    // replay or detach. The worker authenticates its leaves before the first move.
    return this.store.transact(db => removal.parse(db.prepare(`INSERT INTO workflow_repository_digest_removals
      (id,digest,device,inode,byte_count,detached,superseded,rollback_nonce,rollback_entry,rollback_phase)
      VALUES(?,?,?,?,?,1,1,?,'artifact','ready') RETURNING *`)
      .get(id, digest, String(dir.dev), String(dir.ino), bytes, nonce)));
  }
  reserveRollback(id: string, nonce: string, digest: string, dir: DirectoryIdentity,
    payload: Array<RemovalFile & { bytes: number }> | { byteCount: number },
    entry: DigestRemoval["rollback_entry"] = "previous") {
    return this.store.transact(db => {
      const bytes = Array.isArray(payload) ? payload.reduce((sum, file) => sum + file.bytes, 0) : payload.byteCount;
      const ticket = removal.parse(db.prepare(`INSERT INTO workflow_repository_digest_removals
        (id, digest, device, inode, byte_count, detached, superseded, rollback_nonce, rollback_entry)
        VALUES(?,?,?,?,?,1,1,?,?) RETURNING *`).get(id, digest, String(dir.dev), String(dir.ino), bytes, nonce, entry));
      if (Array.isArray(payload)) this.recordRemovalFiles(id, payload.map(({ name, identity }) => ({ name, identity })), true);
      return this.transferDisplacedCharge(ticket);
    });
  }
  // A legacy replay may already have a rollback ticket for a displaced generation.
  // Transfer only accounting records, never a ticket that has begun moving files.
  transferDisplacedCharge(ticket: DigestRemoval) {
    if (!ticket.rollback_nonce) unavailable();
    return this.store.transact(db => {
      const displaced = db.prepare(`DELETE FROM workflow_repository_digest_removals
        WHERE digest=? AND device=? AND inode=? AND superseded=1 AND detached=0 AND directory_removed=0
          AND rollback_nonce IS NULL AND quarantined=0 AND transit_guard IS NULL AND transit_revision=0
          AND NOT EXISTS (SELECT 1 FROM workflow_repository_removal_files f WHERE f.removal_id=workflow_repository_digest_removals.id)
        RETURNING byte_count`).all(ticket.digest, ticket.device, ticket.inode);
      if (!displaced.length || ticket.rollback_phase === "adopted") return ticket;
      const charge = displaced.reduce((bytes, row) => Math.max(bytes, Number(row.byte_count)), ticket.byte_count);
      return removal.parse(db.prepare("UPDATE workflow_repository_digest_removals SET byte_count=? WHERE id=? RETURNING *").get(charge, ticket.id));
    });
  }
  reserveRollbackRemainder(ticket: DigestRemoval, identity: DirectoryIdentity, files: Array<RemovalFile & { bytes: number }>) {
    return this.store.transact(db => {
      // Only reuse the private slot once the receipt for the first directory and
      // both parent syncs are durable. The new inventory gets its own byte charge.
      if (!db.prepare(`DELETE FROM workflow_repository_digest_removals WHERE id=? AND rollback_entry='previous'
        AND rollback_phase='synced' AND directory_removed=1 AND transit_guard IS NULL`).run(ticket.id).changes) unavailable();
      return this.readyRollback(this.reserveRollback(ticket.id, ticket.rollback_nonce ?? unavailable(), ticket.digest, identity, files, "artifact"));
    });
  }
  readyRollback(ticket: DigestRemoval) {
    return this.store.transact(db => removal.parse(db.prepare(`UPDATE workflow_repository_digest_removals
      SET rollback_phase='ready' WHERE id=? AND rollback_nonce IS NOT NULL AND rollback_phase='reserved' RETURNING *`).get(ticket.id)));
  }
  confirmRollbackSynced(id: string) {
    this.store.transact(db => {
      if (!db.prepare(`UPDATE workflow_repository_digest_removals SET rollback_phase='synced'
        WHERE id=? AND rollback_nonce IS NOT NULL AND rollback_phase='ready' AND directory_removed=1 AND transit_guard IS NULL`).run(id).changes) unavailable();
    });
  }
  recordRemovalFiles(id: string, files: RemovalFile[], verified: boolean) {
    this.store.transact(db => db.prepare("INSERT INTO workflow_repository_removal_files(removal_id,inventory_json,verified) VALUES(?,?,?)")
      .run(id, JSON.stringify(files), Number(verified)));
  }
  removalFiles(id: string) {
    const row = this.store.transact(db => db.prepare("SELECT phase,inventory_json,verified FROM workflow_repository_removal_files WHERE removal_id=?").get(id));
    if (!row) return null;
    const { phase, inventory_json, verified } = removalFileRecord.parse(row);
    return { phase, verified: !!verified, files: fileInventory.parse(JSON.parse(inventory_json)) };
  }
  advanceRemovalFiles(id: string, from: "reserved" | "moving", to: "moving" | "staged") {
    this.store.transact(db => {
      if (!db.prepare("UPDATE workflow_repository_removal_files SET phase=? WHERE removal_id=? AND phase=? RETURNING removal_id").get(to, id, from)) unavailable();
    });
  }
  confirmDetach(id: string) {
    return this.store.transact(db => {
      const row = db.prepare("UPDATE workflow_repository_digest_removals SET detached=1 WHERE id=? AND transit_guard IS NULL RETURNING *").get(id);
      return row ? removal.parse(row) : unavailable();
    });
  }
  beginTransit(ticket: DigestRemoval, guard: string) {
    return this.store.transact(db => {
      const row = db.prepare(`UPDATE workflow_repository_digest_removals SET transit_guard=?, transit_revision=transit_revision+1
        WHERE id=? AND detached=? AND directory_removed=0 AND transit_guard IS ? AND transit_revision=? RETURNING *`)
        .get(guard, ticket.id, ticket.detached, ticket.transit_guard, ticket.transit_revision);
      return row ? removal.parse(row) : unavailable();
    });
  }
  finishTransit(ticket: DigestRemoval) {
    return this.store.transact(db => !!db.prepare(`UPDATE workflow_repository_digest_removals SET transit_guard=NULL
      WHERE id=? AND transit_guard=? AND transit_revision=? RETURNING id`).get(ticket.id, ticket.transit_guard, ticket.transit_revision));
  }
  hasTransit(guard: string) {
    return this.store.transact(db => !!db.prepare("SELECT 1 FROM workflow_repository_digest_removals WHERE transit_guard GLOB ? LIMIT 1").get(guard + "/*"));
  }
  confirmDirectoryRemoved(id: string) {
    this.store.transact(db => db.prepare("UPDATE workflow_repository_digest_removals SET directory_removed=1 WHERE id=? AND detached=1").run(id));
  }
  recordRemovalReceipt(id: string, inode: string) {
    this.store.transact(db => {
      if (!db.prepare(`UPDATE workflow_repository_digest_removals SET receipt_inode=?
        WHERE id=? AND detached=1 AND (receipt_inode IS NULL OR receipt_inode=?) RETURNING id`).get(inode, id, inode)) unavailable();
    });
  }
  finishRemoval(ticket: DigestRemoval) {
    return this.store.transact(db => {
      const row = db.prepare(`DELETE FROM workflow_repository_digest_removals
        WHERE id=? AND transit_guard IS NULL AND (
          (directory_removed=1 AND (rollback_nonce IS NULL OR rollback_phase='synced'))
          OR (rollback_entry='artifact' AND rollback_phase='adopted' AND byte_count=0)
        ) RETURNING superseded`).get(ticket.id);
      if (!row) return false;
      this.reported.delete(row.superseded ? ticket.id : ticket.digest);
      if (row.superseded) this.forgetUnusedManifest(ticket.digest);
      else if (!this.cleanup(ticket.digest)) unavailable();
      return true;
    });
  }
  finishLease(id: string) {
    return this.store.transact(db => db.prepare(`SELECT digest FROM workflow_repository_workloads w JOIN workflow_repository_local_owners o ON o.workload_id=w.id
      WHERE o.lease_id=? AND o.lease_deleted=1`).get(id)?.digest);
  }
  hasArtifact(digest: string) {
    return this.store.transact((db) =>
      Boolean(db.prepare("SELECT 1 FROM workflow_repository_artifacts WHERE digest=?").get(digest)),
    );
  }
  artifacts() {
    return this.store.transact((db) =>
      db
        .prepare("SELECT * FROM workflow_repository_artifacts")
        .all()
        .map((row) => artifactDomain.parse(row)),
    );
  }
  verified(digest: string) {
    this.store.transact((db) =>
      db
        .prepare(
          "UPDATE workflow_repository_artifacts SET state='ready', verified_at=?, verification_error=NULL WHERE digest=? AND state IN ('ready','failed')",
        )
        .run(Date.now(), digest),
    );
  }
  unavailable(digest: string | null) {
    this.store.transact((db) => {
      const update = "UPDATE workflow_repository_artifacts SET state='failed', verification_error='artifact_unavailable' WHERE state='ready'";
      if (digest === null) db.prepare(update).run();
      else db.prepare(update + " AND digest=?").run(digest);
    });
  }
  recordDeletionFailure(digest: string, error: unknown, ticket?: DigestRemoval) {
    // Every sweep retries. Report a reason once, and again only after a restart or a success.
    const snapshot = ticket?.superseded ? ticket.id : digest, code = workflowErrorCode(error);
    const reported = this.reported.get(snapshot) ?? new Set();
    if (!reported.has(code)) workflowLog("warn", { event: "repository_digest_cleanup", error: code });
    this.reported.set(snapshot, reported.add(code));
    this.store.transact(db => {
      const now = Date.now();
      if (ticket) {
        const row = db.prepare(`UPDATE workflow_repository_digest_removals SET cleanup_attempted_at=?, cleanup_error='deletion_failed'
          WHERE id=? RETURNING superseded`).get(now, ticket.id);
        if (!row || row.superseded) return;
      }
      db.prepare(`UPDATE workflow_repository_artifacts SET cleanup_attempted_at=?, cleanup_error='deletion_failed'
        WHERE digest=? AND state='cleanup_pending'`).run(now, digest);
    });
  }
  private cleanup(digest: string) {
    return this.store.transact((db) => {
      if (
        db
          .prepare("SELECT 1 FROM workflow_repository_snapshot_claims WHERE digest=? AND state!='released'")
          .get(digest)
      )
        return false;
      // Query history outlives the snapshot payload and its last ownership claim.
      db.prepare(`UPDATE workflow_submissions SET repository_snapshot_summary_json=(
        SELECT json_object('digest',digest,'retained',json_extract(metadata_json,'$.retainedCommitCount'),
          'frontier',json_array_length(metadata_json,'$.frontier')) FROM workflow_repository_artifacts WHERE digest=?
        ) WHERE id IN (SELECT submission_id FROM workflow_repository_snapshot_claims WHERE digest=? AND state='released')`
      ).run(digest, digest);
      db.prepare("DELETE FROM workflow_repository_snapshot_claims WHERE digest=? AND state='released'").run(
        digest,
      );
      db.prepare("DELETE FROM workflow_repository_artifacts WHERE digest=?").run(digest);
      this.forgetUnusedManifest(digest);
      return true;
    });
  }
  status() {
    const row = this.store.transact((db) =>
      db
        .prepare(
          `SELECT
      (SELECT count(*) FROM workflow_repository_snapshot_claims WHERE state='active') AS active,
      count(*) FILTER(WHERE state='cleanup_pending') + (SELECT count(*) FROM workflow_repository_digest_removals WHERE superseded=1 AND rollback_phase!='adopted') AS cleanup,
      coalesce(sum(max(json_extract(a.metadata_json,'$.byteCount'),coalesce(q.byte_count,0))),0) +
      (SELECT coalesce(sum(byte_count),0) FROM workflow_repository_digest_removals WHERE superseded=1) AS bytes
      FROM workflow_repository_artifacts a
      LEFT JOIN workflow_repository_digest_removals q ON q.digest=a.digest AND q.superseded=0 AND q.quarantined=1`,
        )
        .get(),
    );
    return z.object({ active: z.int(), cleanup: z.int(), bytes: z.int() }).parse(row);
  }
}
