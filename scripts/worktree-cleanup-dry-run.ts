/**
 * Read-only dry run of automatic worktree cleanup against a COPY of an operator's database.
 *
 *   node --import tsx scripts/worktree-cleanup-dry-run.ts \
 *     --db <copy of harness.db> --state <the operator's state directory> \
 *     --sessions <GET /api/sessions JSON> --agent-cwds <JSON array of agent process cwds> \
 *     --at <ISO time the snapshots were taken> --out <report.md>
 *
 * What it does not do: open the live database (it refuses one named `harness.db` inside
 * `--state`), write anywhere but `--out`, run Git, or move, release or delete anything. It reads
 * folder listings, `.git` link files and `du` sizes under `--state`, the same reads the Leftover
 * checkouts inventory makes. Over what it read it runs the sweep's own leftover planning
 * (`planLeftovers`, `planRegisteredLeftovers`) and retention's checkout-use rule
 * (`checkoutUseBlocker`). Retention rows and pool leases it classifies with its own summary
 * rules, not the sweep's `classifyOwnedCheckouts`, so its counts are an estimate for review and
 * retention's live proofs decide.
 *
 * What it cannot prove: a checkout's cleanliness and publication need Git reads of the checkout,
 * which the sweep runs at the deadline and this report deliberately does not. Those checkouts are
 * reported as eligible pending those proofs, never as reclaimed.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";

const { values } = parseArgs({
  options: {
    db: { type: "string" }, state: { type: "string" }, sessions: { type: "string" },
    "agent-cwds": { type: "string" }, at: { type: "string" }, out: { type: "string" },
  },
});
for (const name of ["db", "state", "sessions", "agent-cwds", "at", "out"] as const) {
  if (!values[name]) throw new Error(`--${name} is required`);
}
const state = realpathSync(values.state!);
const dbPath = realpathSync(values.db!);
const live = join(state, "harness.db");
if (existsSync(live) && statSync(live).ino === statSync(dbPath).ino) throw new Error("refusing the live database: pass a copy");
if (dbPath.startsWith(`${state}/`)) throw new Error("refusing a database inside the live state directory: pass a copy");
// The report is the one file written, and it never replaces anything but an earlier report: a
// database path is refused outright, and an existing file only if it starts with the report's
// own heading. A new path is created exclusively, so nothing appears there meanwhile.
const REPORT_HEADING = "# Automatic worktree cleanup: read-only dry run";
const outPath = join(realpathSync(dirname(resolve(values.out!))), basename(resolve(values.out!)));
if (outPath === dbPath || outPath === live) throw new Error("refusing to write the report over a database");
const outExists = existsSync(outPath);
if (outExists && (!statSync(outPath).isFile() || !readFileSync(outPath, "utf8").startsWith(REPORT_HEADING))) {
  throw new Error("refusing to overwrite a file that is not an earlier dry-run report: choose a new --out");
}
// Nothing below may resolve the operator's state as its own: daemon modules read MISSION_HOME.
process.env.MISSION_HOME = mkdtempSync(join(tmpdir(), "mc-dry-run-"));

const { WorktreeLeftovers, measureLeftoverBytes } = await import("../src/server/worktrees/leftovers.ts");
const { planLeftovers, planRegisteredLeftovers, SweepTallies, sanitizeReason } = await import("../src/server/worktrees/automatic-cleanup.ts");
const { worktreeUsedBy } = await import("../src/server/worktrees/use-reservation.ts");
const { checkoutUseBlocker } = await import("../src/server/worktrees/checkout-use.ts");
const { CheckLeaseStore } = await import("../src/server/workflows/check-lease.ts");
const { UNRESOLVED_TRANSFER_SQL } = await import("../src/server/session-transfers/store.ts");
const { canonicalWorktreePath } = await import("../src/server/worktrees/path.ts");
const { taskRepoRefs } = await import("../src/shared/task-repos.ts");
const { formatBytes } = await import("../src/shared/format-bytes.ts");
type Task = import("../src/shared/types.ts").Task;

const db = new DatabaseSync(dbPath, { readOnly: true });

const sessions = (JSON.parse(readFileSync(values.sessions!, "utf8")) as Array<{ id: string; state: string; cwd: string | null; gitRoot?: string | null; workspaceRoot?: string | null }>)
  .filter((session) => session.state !== "exited");
const agentCwds = JSON.parse(readFileSync(values["agent-cwds"]!, "utf8")) as string[];
const sessionCwds = new Set(sessions.flatMap((session) => [session.cwd, session.gitRoot, session.workspaceRoot]).filter(Boolean) as string[]);
// A discovered agent with no card is a hidden discovery; its cwd is all the rule sees.
const hidden = agentCwds.filter((cwd) => !sessionCwds.has(cwd)).map(canonicalWorktreePath);

type Row = Record<string, unknown>;
const all = (sql: string, ...args: Array<string | number | null>) => db.prepare(sql).all(...args) as Row[];
const retentionDays = (() => {
  const row = all("SELECT value FROM app_config WHERE key = 'worktrees'")[0];
  const parsed = row ? JSON.parse(String(row.value)) as { taskRetentionDays?: number } : {};
  return parsed.taskRetentionDays ?? 7;
})();

const taskRows = all(`SELECT * FROM tasks t WHERE t.status NOT IN ('done','failed','cancelled')
  OR t.id IN (SELECT task_id FROM task_worktree_retention)
  OR t.id IN (SELECT substr(active_owner_key, 1, instr(active_owner_key, ':') - 1) FROM worktree_slots WHERE active_owner_kind = 'task')`);
const repos = new Map<string, Row[]>();
for (const repo of all("SELECT * FROM task_repos ORDER BY position")) {
  repos.set(String(repo.task_id), [...(repos.get(String(repo.task_id)) ?? []), repo]);
}
const toTask = (row: Row): Task => ({
  id: row.id, status: row.status, kind: row.kind, workspaceKind: row.workspace_kind, sessionId: row.session_id,
  repoRoot: row.repo_root, worktreePath: row.worktree_path, branch: row.branch, provider: row.provider,
  worktreeLeaseId: row.worktree_lease_id, baseSha: row.base_sha, homeName: row.home_name,
  hibernation: row.hibernation ? JSON.parse(String(row.hibernation)) : null,
  extraRepos: (repos.get(String(row.id)) ?? []).map((repo) => ({
    repoRoot: repo.repo_root, worktreePath: repo.worktree_path, branch: repo.branch, provider: repo.provider,
    baseSha: repo.base_sha, worktreeLeaseId: repo.worktree_lease_id,
  })),
}) as unknown as Task;
const tasks = new Map(taskRows.map((row) => [String(row.id), toTask(row)]));
const pathsOf = (task: Task) => taskRepoRefs(task).flatMap((ref) => ref.worktreePath ? [canonicalWorktreePath(ref.worktreePath)] : []);
/** What another task owns or reserves, as retention counts it: its checkouts and any hibernated one. */
const reservedPathsOf = (task: Task) => {
  const hibernated = (task.hibernation as { checkout?: { path?: string } } | null)?.checkout?.path;
  return hibernated ? [...pathsOf(task), canonicalWorktreePath(hibernated)] : pathsOf(task);
};
const terminal = (task: Task) => ["done", "failed", "cancelled"].includes(task.status);
const sdkRows = all("SELECT id, cwd, task_id, extra_dirs_json, status FROM sdk_sessions WHERE status IS NULL OR status IN ('hibernated','running','idle')");
// The same live check-lease states and unresolved transfers retention reads, over the copy.
const checkPaths = new CheckLeaseStore(db).livePaths().map(canonicalWorktreePath);
const transfers = all(`SELECT task_id, facts_json FROM session_runtime_transfers WHERE ${UNRESOLVED_TRANSFER_SQL}`)
  .map((row) => ({ taskId: row.task_id as string | null, cwd: canonicalWorktreePath(String((JSON.parse(String(row.facts_json)) as { cwd: string }).cwd)) }));
const episodes = new Map(all("SELECT task_id, session_id FROM task_work_episode_bindings").map((row) => [String(row.task_id), String(row.session_id)]));
const liveIds = new Set(sessions.map((session) => session.id));
/** An SDK row's granted directories: null when none were recorded, which holds everything. */
function sdkGrants(row: Row): string[] | null {
  if (row.extra_dirs_json === null) return null;
  try {
    const parsed = JSON.parse(String(row.extra_dirs_json)) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : null;
  } catch {
    return null;
  }
}
const sdkSessions = sdkRows.map((row) => {
  const grants = sdkGrants(row);
  return { taskId: row.task_id as string | null, cwd: canonicalWorktreePath(String(row.cwd)), extraDirs: grants && grants.map(canonicalWorktreePath) };
});

/**
 * Retention's own use rule (`checkoutUseBlocker`, which `TaskManager` also calls), over the
 * snapshots. A snapshot cannot see SDK launches, terminal resources or homes in flight, so a
 * session owns a task's resources here only as the task's recorded session.
 */
function checkoutUserBlocker(task: Task): string | null {
  return checkoutUseBlocker({
    taskId: task.id,
    paths: pathsOf(task),
    sessions: sessions.map((session) => ({
      id: session.id, ownsTask: session.id === task.sessionId,
      paths: [session.cwd, session.gitRoot, session.workspaceRoot].filter(Boolean).map((p) => canonicalWorktreePath(p!)),
    })),
    episodeSessionId: episodes.get(task.id) ?? null,
    hiddenCwds: hidden,
    otherTasks: [...tasks.values()].filter((other) => other.id !== task.id).map(reservedPathsOf),
    sdkSessions,
    transfers,
    checkLeasePaths: checkPaths,
  });
}

// ---- classes a and b: the retention ledger -------------------------------------------------------
interface Line { reason: string; count: number; bytes: number }
const groups = new Map<string, Map<string, Line>>();
const add = (group: string, reason: string, bytes = 0) => {
  const lines = groups.get(group) ?? new Map<string, Line>();
  const line = lines.get(reason) ?? { reason, count: 0, bytes: 0 };
  line.count += 1;
  line.bytes += bytes;
  lines.set(reason, line);
  groups.set(group, lines);
};
const sized = async (paths: readonly string[]) => {
  let bytes = 0;
  for (const path of paths) bytes += (await measureLeftoverBytes(path)) ?? 0;
  return bytes;
};

const retention = all("SELECT task_id, last_error, cleanup_state, cleanup_due_at FROM task_worktree_retention");
const before = new Map<string, number>();
for (const row of retention) before.set(String(row.last_error ?? "(none)"), (before.get(String(row.last_error ?? "(none)")) ?? 0) + 1);
for (const row of retention) {
  const task = tasks.get(String(row.task_id));
  if (!task || !terminal(task)) { add("retention", "not a finished task any more; the next full pass prunes the row"); continue; }
  const poolOnly = taskRepoRefs(task).filter((ref) => ref.worktreePath).every((ref) => ref.provider === "mission");
  const group = poolOnly ? "retention: pool slots" : "retention: task checkouts";
  const blocker = checkoutUserBlocker(task);
  if (blocker) { add(group, `skipped: ${blocker}`); continue; }
  const paths = pathsOf(task);
  const present = paths.filter((path) => existsSync(path));
  // The orphan class finishes an absent checkout only at its exact slot path, on a physical
  // state directory, with no copy an interrupted removal set aside beside it
  // (test/task-worktree-orphan-reclaim.test.ts: "a checkout already removed by hand completes cleanly").
  const setAside = paths.some((path) => {
    try {
      return readdirSync(dirname(path)).some((name) => name.startsWith(`.${basename(path)}.reclaim-`));
    } catch {
      return false;
    }
  });
  const slotPath = task.worktreePath === join(state, "worktrees", task.id);
  if (present.length === 0 && (setAside || (!poolOnly && !slotPath))) {
    add(group, `skipped: ${setAside ? "an earlier removal left this checkout set aside" : "the checkout is gone but is not at its own slot path"}`);
  } else if (present.length === 0) {
    add(group, `acts after the window (${retentionDays} days from the first pass): checkout already gone, so only the ledger and task fields clear; frees no disk`);
  } else if (poolOnly) {
    add(group, "acts at the first pass: early return to its pool once the slot is proved clean and published (Git proofs run then, not here); the slot stays warm in its pool, so no disk is freed", 0);
  } else {
    add(group, `acts after the window (${retentionDays} days) once proved clean and published: moved to the holding area with git worktree move, purged after the hold; otherwise skipped with that reason`, await sized(present));
  }
}

// ---- class b: every leased slot ------------------------------------------------------------------
const slots = all("SELECT * FROM worktree_slots");
for (const slot of slots) {
  if (slot.state === "quarantined") {
    const operator = slot.quarantine_category !== "observation" || slot.active_lease_id !== null;
    add("quarantined slots", `${operator ? "reported, needs you" : "reported; Reconcile returns it once re-proven"}: ${sanitizeReason(String(slot.quarantine_reason ?? "no reason recorded")).slice(0, 120)}`);
    continue;
  }
  if (slot.state !== "leased") continue;
  // A manual, check or other non-task lease is its owner's to return; it names no task.
  if (slot.active_owner_kind !== "task") {
    add("leased slots", `leased by a ${String(slot.active_owner_kind ?? "unknown")} owner, not a task: not a sweep candidate; its owner returns it`);
    continue;
  }
  const key = String(slot.active_owner_key ?? "");
  const task = tasks.get(key.slice(0, key.lastIndexOf(":")));
  if (!task) { add("leased slots", "reported, needs you: its owning task no longer exists"); continue; }
  if (terminal(task)) { add("leased slots", `finished task: ${checkoutUserBlocker(task) ? `skipped: ${checkoutUserBlocker(task)}` : "returned by retention's early return once proved clean and published"}`); continue; }
  const inUse = (task.sessionId !== null && liveIds.has(task.sessionId)) ||
    sessions.some((session) => session.cwd && worktreeUsedBy([String(slot.path)], [canonicalWorktreePath(session.cwd)]));
  add("leased slots", inUse ? "in use by a running task's live session; not a candidate"
    : "running task with no live session in it: settled if its session is provably gone (proved at the sweep), then returned by retention's proofs; otherwise reported");
}

// ---- classes c and d: the Leftover checkouts inventory, read without Git ----------------------
const pools = all("SELECT * FROM worktree_pools").map((row) => ({
  id: String(row.id), gitCommonDirectory: String(row.git_common_dir), mainCheckoutRoot: String(row.main_checkout_root),
  poolPath: String(row.pool_path), ordinalHighWater: Number(row.ordinal_high_water), lastReconciledAt: null, reconciliationError: null,
  recentRebuilds: [], replacementsOwed: 0, createdAt: 0, updatedAt: 0,
}));
const slotRows = slots.map((row) => ({ id: String(row.id), poolId: String(row.pool_id), ordinal: Number(row.ordinal), path: String(row.path), state: String(row.state) }));
const checkStates = all("SELECT lease_path, cleanup_state AS state FROM workflow_check_leases");
const managed = new Set(all("SELECT path FROM managed_episode_checkouts WHERE returned_at IS NULL").map((row) => canonicalWorktreePath(String(row.path))));
const leftovers = new WorktreeLeftovers({
  roots: { task: join(state, "worktrees"), check: join(state, "check-worktrees") },
  tasks: () => [...tasks.values(), ...all("SELECT * FROM tasks WHERE worktree_path IS NOT NULL").map(toTask)],
  checkOwned: (paths) => new Set(paths.filter((path) => checkStates.some((row) => row.state !== "returned" && canonicalWorktreePath(String(row.lease_path)) === canonicalWorktreePath(path)))),
  managedOwned: (paths) => new Set(paths.filter((path) => managed.has(canonicalWorktreePath(path)))),
  pools: () => pools as never,
  slots: () => slotRows as never,
  occupancy: async (paths) => new Map(paths.map((path) => [path, { status: "unknown" as const, reason: "not inspected by the dry run" }])),
  archives: null,
  diskBytes: measureLeftoverBytes,
  remove: async () => { throw new Error("the dry run removes nothing"); },
});
const view = await leftovers.inventory();
// The sweep skips a leftover holding any file no commit holds. A residue or empty folder's files
// are read without Git by the inventory's own preview; occupancy is proved at the sweep, so the
// preview here is told nothing occupies it and only its content verdict is used.
const contentReader = new WorktreeLeftovers({
  roots: { task: join(state, "worktrees"), check: join(state, "check-worktrees") },
  tasks: () => [...tasks.values(), ...all("SELECT * FROM tasks WHERE worktree_path IS NOT NULL").map(toTask)],
  checkOwned: (paths) => new Set(paths.filter((path) => checkStates.some((row) => row.state !== "returned" && canonicalWorktreePath(String(row.lease_path)) === canonicalWorktreePath(path)))),
  managedOwned: (paths) => new Set(paths.filter((path) => managed.has(canonicalWorktreePath(path)))),
  pools: () => pools as never,
  slots: () => slotRows as never,
  occupancy: async (paths) => new Map(paths.map((path) => [path, { status: "known" as const, occupants: [] }])),
  archives: null,
  diskBytes: async () => null,
  remove: async () => { throw new Error("the dry run removes nothing"); },
});
const tallies = new SweepTallies();
const planned = planLeftovers(view, join(state, "check-worktrees"), tallies, Number.MAX_SAFE_INTEGER);
const entrySize = new Map(view.entries.map((entry) => [entry.id, entry]));
for (const plan of planned) {
  const group = plan.class === "check-residue" ? "check worktrees" : "leftovers";
  if (plan.request.action === "removeLeftovers") {
    const entry = entrySize.get(plan.request.entries[0]!)!;
    if (entry.kind === "orphaned") {
      add(group, "acts if it holds no file no commit holds (compared with Git at the sweep, not here): moved to the holding area; otherwise skipped, needs you",
        (await measureLeftoverBytes(entry.path)) ?? 0);
      continue;
    }
    const part = await contentReader.preview(plan.request, new Set());
    if (part.risks.some((risk) => risk.key === "local-files")) {
      add(group, "skipped, needs you: it holds files no commit holds; review it in Leftover checkouts", (await measureLeftoverBytes(entry.path)) ?? 0);
      continue;
    }
    if (part.blockers.length > 0) {
      add(group, `skipped: ${sanitizeReason(part.blockers[0]!)}`);
      continue;
    }
    add(group, `acts: ${entry.kind} folder moved to the holding area, purged after the hold (process occupancy is proved at the sweep)`,
      (await measureLeftoverBytes(entry.path)) ?? 0);
  } else if (plan.request.action === "pruneRegistrations") {
    add(group, "acts: dead Git registration's administrative folder moved to the holding area");
  } else {
    const count = view.emptyOrdinals.filter((ordinal) => plan.request.action === "removeEmptyOrdinals" && ordinal.poolId === plan.request.poolId).length;
    for (let i = 0; i < count; i += 1) add(group, "acts: empty pool slot folder no slot row names, removed with rmdir");
  }
}
for (const plan of planRegisteredLeftovers(view, Number.MAX_SAFE_INTEGER)) {
  add(plan.class === "check-residue" ? "check worktrees" : "leftovers",
    "acts if settled, unoccupied, unlocked, clean, every commit published to a freshly fetched origin and no link escaping it (Git read at the sweep, not here): moved to the holding area with git worktree move; otherwise skipped with that reason",
    (await measureLeftoverBytes(plan.entry.path)) ?? 0);
}
for (const skip of tallies.skipped()) {
  for (let i = 0; i < skip.count; i += 1) add(skip.class === "check-residue" ? "check worktrees" : "leftovers", `skipped${skip.needsOperator ? ", needs you" : ""}: ${skip.reason}`);
}

// ---- the report -------------------------------------------------------------------------------
const out: string[] = [
  REPORT_HEADING,
  "",
  `Snapshots taken ${values.at}: a copy of the database (\`VACUUM INTO\` from a read-only connection), \`GET /api/sessions\` (${sessions.length} live sessions), and the cwd of every running agent process (${agentCwds.length}, ${hidden.length} with no session card).`,
  `Retention window read from the copy: ${retentionDays} days. Nothing was moved, released or deleted, and no Git command ran.`,
  "",
  "## Retention rows before the fix",
  "",
  `${retention.length} rows. Their stored blockers:`,
  "",
  ...[...before].map(([reason, count]) => `- ${count} × ${reason}`),
  "",
];
for (const [group, lines] of groups) {
  const total = [...lines.values()].reduce((sum, line) => sum + line.count, 0);
  out.push(`## ${group[0]!.toUpperCase()}${group.slice(1)} (${total})`, "", "| Count | Size | Outcome |", "| ---: | ---: | --- |");
  for (const line of [...lines.values()].sort((a, b) => b.count - a.count)) {
    out.push(`| ${line.count} | ${line.bytes > 0 ? formatBytes(line.bytes) : "-"} | ${line.reason.replace(/\|/g, "\\|")} |`);
  }
  out.push("");
}
writeFileSync(outPath, `${out.join("\n")}\n`, { flag: outExists ? "w" : "wx" });
console.log(out.join("\n"));
db.close();
