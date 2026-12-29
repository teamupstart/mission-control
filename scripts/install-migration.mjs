import { APP_BUNDLE_NAME as CURRENT_APP_NAME, LEGACY_APP_BUNDLE_NAME, isManagedBundleName } from "../src/shared/app-naming.mjs";
// Versioned, Node-only relocation contract. The detached helper owns this journal;
// the target writes a separate acknowledgment and cannot publish its own receipt.
import { execFileSync } from "node:child_process";
import { prepareStagedInstall, validateStagedInstall, stageInstallBundle, inspectBundle, requireInstallSpace, verifyBinaryBuild } from "./install-staged-app.mjs";
import { writeReceipt } from "../src/shared/install-receipt.mjs";
import { randomBytes, createHash } from "node:crypto";
import {
  accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { validateReceipt, isTrustedInstallRepo, CANONICAL_REPO } from "../src/shared/install-receipt-schema.mjs";
import { stagedBundleRevision } from "../src/shared/staged-bundle.mjs";
import { APP_BUNDLE_NAME, BUNDLE_COPY_ARGUMENTS, SYSTEM_APPS_DIR, reserveRenamedApp, publishRenamedApp, removeRenamedBundle, bundleShortVersion, replaceAppBundle, stagingPaths, RESTORE_AUTHORIZATION_PROMPT } from "./app-bundle-swap.mjs";
import { inspectInstallDirectory, installDirectoryProblem } from "./install-destination.mjs";
import { acquireHelperLock, releaseHelperLock, realHelperLockOperations, parseClaimEntryName, HELPER_LOCK_DIR_NAME } from "./update-lock.mjs";
import { sanitizeDiagnostic } from "./update-diagnostic.mjs";
import { DAEMON_LABEL, FOREMAN_LABEL, SERVICE_LABELS } from "./launchd-service.mjs";

export const MIGRATION_PROTOCOL = 1;
export const MIGRATION_JOURNAL = "install-migration.json";
export const MIGRATION_ACK = "install-migration-ready.json";
export const MIGRATION_LAUNCH = "install-migration-launch.json";
export const MIGRATION_STAGES = ["prepared", "target-staged", "target-ready", "receipt-committed", "repair-required", "complete", "restored", "target-launching", "source-backed-up", "target-staging"];
export const MIGRATION_TIMEOUT_MS = 120_000;
/**
 * Where the opt-in background service is, as this attempt left it. The journal records the jobs the attempt
 * stopped and which build they were last started from, so a restore or a crash recovery stops exactly what the
 * attempt started and starts it again from whichever app is installed, and the startup check can tell the
 * service's daemon from any other one on the port.
 */
export const SERVICE_STATES = ["stopped", "restarted-from-target", "restarted-from-source"];
const NONCE = /^[a-f0-9]{64}$/;
const SHA = /^[a-f0-9]{40}$/;
const MAX_JOURNAL_BYTES = 256 * 1024;

/**
 * Remove the launch record and any private sibling a writer interrupted mid-publication left
 * behind (`publishLaunchRecord` in `migration-runtime.mjs`). No reader opens those siblings.
 */
export function removeLaunchRecords(stateDirectory) {
  rmSync(join(stateDirectory, MIGRATION_LAUNCH), {force: true});
  const prefix = `${MIGRATION_LAUNCH}.`;
  let names = [];
  try { names = readdirSync(stateDirectory); } catch { return; }
  for (const name of names) if (name.startsWith(prefix) && name.endsWith(".tmp")) rmSync(join(stateDirectory, name), {force: true});
}

export function readMigrationJson(path) {
  const stats = lstatSync(path);
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_JOURNAL_BYTES) {
    throw new Error("The migration record is not a bounded regular file.");
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

export function atomicMigrationJson(path, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_JOURNAL_BYTES) throw new Error("The migration record is too large.");
  const temporary = `${path}.${randomBytes(16).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function receiptDigest(receipt) {
  // Stable for field ordering, but includes unknown additive fields. Recovery must not
  // overwrite a receipt another installer or the operator changed in the meantime.
  const ordered = Object.fromEntries(Object.keys(receipt).sort().map((key) => [key, receipt[key]]));
  return createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
}

export function migrationBundleIdentity(bundle) {
  const stats = lstatSync(bundle);
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error("The app bundle is not a real directory.");
  const pkg = readMigrationJson(join(bundle, "Contents", "Resources", "app", "package.json"));
  return {
    commit: typeof pkg.missionCommit === "string" && SHA.test(pkg.missionCommit) ? pkg.missionCommit : null,
    version: bundleShortVersion(bundle),
    revision: stagedBundleRevision(stats),
    protocol: pkg.missionInstallMigration?.protocol === MIGRATION_PROTOCOL ? MIGRATION_PROTOCOL : null,
    automatic: pkg.missionInstallMigration?.automatic === true,
  };
}

function sameBuild(found, expected) {
  return found.commit === expected.commit && found.version === expected.version && found.protocol === expected.protocol && found.automatic === expected.automatic;
}

// The retained source keeps its directory identity; a copied target necessarily
// gets a different revision and continues to use the build-only comparison.
function sameSourceBundle(plan) {
  try {
    const found = migrationBundleIdentity(plan.source);
    return sameBuild(found, plan.sourceIdentity) && found.revision === plan.sourceIdentity.revision;
  } catch { return false; }
}

function requireUnchangedSource(plan) {
  if (!sameSourceBundle(plan)) throw new Error("The retained system app changed. Recovery will not launch it.");
}

function canonicalDirectory(path) {
  const real = realpathSync(path);
  const stat = statSync(real);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("The migration directory is not owned by this account.");
  }
  accessSync(real, constants.W_OK | constants.X_OK);
  return real;
}

/** Policy roots are injected only by filesystem tests. Production always uses homedir. */
export function migrationPaths(home = homedir(), systemDirectory = SYSTEM_APPS_DIR) {
  return { source: join(systemDirectory, LEGACY_APP_BUNDLE_NAME), target: join(home, "Applications", LEGACY_APP_BUNDLE_NAME) };
}

export function validateMigrationPaths(plan, { home = homedir(), systemDirectory = SYSTEM_APPS_DIR } = {}) {
  const paths = migrationPaths(home, systemDirectory);
  if (plan.source !== paths.source || plan.target !== paths.target || plan.source === plan.target) {
    throw new Error("The migration does not name this account's system and personal app locations.");
  }
  const realHome = canonicalDirectory(home);
  const problem = installDirectoryProblem(inspectInstallDirectory(dirname(plan.target), home));
  if (problem) throw new Error(problem);
  // A missing Applications directory still requires a writable, owned home, and a
  // dangling symlink is not an absent destination that we are entitled to create.
  if (lstatSync(dirname(plan.target), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("The personal Applications directory must not be a symbolic link.");
  }
  if (existsSync(dirname(plan.target)) && realpathSync(dirname(plan.target)) !== join(realHome, "Applications")) {
    throw new Error("The personal destination escapes this account's home.");
  }
  if (existsSync(plan.source) && realpathSync(plan.source) !== join(realpathSync(systemDirectory), LEGACY_APP_BUNDLE_NAME)) {
    throw new Error("The system source must not be a symbolic link.");
  }
  if (canonicalDirectory(plan.stateDirectory) !== plan.stateDirectory) {
    throw new Error("The migration state home must be resolved before preparing the move.");
  }
}

/** Read-only eligibility, after the updater has validated the staged build's pinned ref. */
export function prepareMigration({ receipt, stagedBundle, stagedRevision, descriptor, stateDirectory, home = homedir(), systemDirectory = SYSTEM_APPS_DIR }) {
  if (validateReceipt(receipt) || !isTrustedInstallRepo(receipt.repo) || receipt.installScope !== undefined) return null;
  const paths = migrationPaths(home, systemDirectory);
  if (receipt.appPath !== paths.source) return null;
  const sourceIdentity = migrationBundleIdentity(paths.source);
  const targetIdentity = migrationBundleIdentity(stagedBundle);
  // No version threshold and no mutable clone claims. An older target deliberately
  // follows the existing in-place helper contract; its next update can relocate.
  if (!sourceIdentity.automatic || sourceIdentity.protocol !== MIGRATION_PROTOCOL || targetIdentity.protocol !== MIGRATION_PROTOCOL) return null;
  if (!sourceIdentity.commit || !targetIdentity.commit || !targetIdentity.version || targetIdentity.revision !== stagedRevision) {
    throw new Error("The migration build identity changed or could not be verified.");
  }
  if (receipt.installedCommit ? receipt.installedCommit !== sourceIdentity.commit : receipt.installedVersion !== sourceIdentity.version) {
    throw new Error("The running system app no longer matches its install receipt.");
  }
  const plan = {
    protocol: MIGRATION_PROTOCOL, nonce: randomBytes(32).toString("hex"),
    ...paths, stateDirectory: realpathSync(stateDirectory), stagedBundle, stagedRevision,
    sourceIdentity, targetIdentity, oldReceipt: receipt,
    intendedReceipt: { ...(descriptor?.receipt ?? receipt), appPath: paths.target, installScope: "user", installedCommit: targetIdentity.commit,
      installedVersion: targetIdentity.version, installedAt: new Date().toISOString() },
  };
  plan.descriptor = descriptor
    ? {...descriptor, receipt: plan.intendedReceipt}
    : prepareStagedInstall({bundle: stagedBundle, revision: stagedRevision, receipt: plan.intendedReceipt});
  validateStagedInstall(plan.descriptor);
  validateMigrationPaths(plan, { home, systemDirectory });
  if (lstatSync(plan.target, { throwIfNoEntry: false })) throw new Error("A personal Mission Control already exists. Move it aside yourself before retrying this update.");
  return plan;
}

/** Protocol 2 extends the existing journal to in-place installation. Protocol 1
 * relocation records remain unchanged and retain their original policy. */
export function prepareInPlaceInstall({descriptor, stateDirectory}) {
  validateStagedInstall(descriptor);
  stateDirectory = realpathSync(stateDirectory);
  const oldReceiptText = readFileSync(join(stateDirectory, "install-receipt.json"), "utf8");
  const oldReceipt = JSON.parse(oldReceiptText);
  if (validateReceipt(oldReceipt)) throw new Error("The current installation receipt is invalid");
  const target = descriptor.receipt.appPath;
  const rename = oldReceipt.appPath === join(dirname(target), LEGACY_APP_BUNDLE_NAME) && target === join(dirname(target), CURRENT_APP_NAME);
  if (target !== oldReceipt.appPath && !rename) throw new Error("An in-place install must preserve the recorded destination");
  const source = oldReceipt.appPath;
  if (rename && lstatSync(target, {throwIfNoEntry: false})) throw new Error("Agent Mission Control.app already exists. Move that copy aside explicitly; it will not be overwritten.");
  if (stateDirectory === realpathSync(source) || stateDirectory.startsWith(`${realpathSync(source)}/`)) throw new Error("The state home must be outside the installed app");
  const sourceIdentity = migrationBundleIdentity(source);
  const targetIdentity = migrationBundleIdentity(descriptor.bundle);
  const metadata = readMigrationJson(join(descriptor.bundle, "Contents/Resources/app/package.json")).missionInstallTransaction;
  if (metadata?.protocol !== 1 || !metadata.receiptSchemas?.includes(descriptor.receipt.schema) || targetIdentity.protocol !== MIGRATION_PROTOCOL) throw new Error("The target does not support the installation transaction and receipt protocol");
  if (rename && metadata.appNaming !== 1) throw new Error("The target cannot migrate the app name. Use the current signed installer.");
  const nonce = randomBytes(32).toString("hex");
  const plan = {protocol: rename ? 3 : 2, kind: rename ? "rename" : "in-place", nonce, source, target, stateDirectory,
    stagedBundle: descriptor.bundle, stagedRevision: descriptor.revision, descriptor,
    sourceIdentity, targetIdentity, oldReceipt, oldReceiptText, intendedReceipt: descriptor.receipt,
    sourceDigest: inspectBundle(source).digest,
    backup: join(stateDirectory, "install-attempts", nonce, "previous.app")};
  validateMigrationPlan(plan);
  return plan;
}

function validateInPlacePlan(plan) {
  if (!["in-place", "rename"].includes(plan.kind) || !NONCE.test(plan.nonce ?? "") || validateReceipt(plan.oldReceipt) || validateReceipt(plan.intendedReceipt)) throw new Error("Invalid in-place installation plan");
  const rename = plan.protocol === 3 && plan.kind === "rename";
  if ((rename ? plan.source !== join(dirname(plan.target), LEGACY_APP_BUNDLE_NAME) || basename(plan.target) !== CURRENT_APP_NAME : plan.source !== plan.target) || plan.source !== plan.oldReceipt.appPath || plan.target !== plan.intendedReceipt.appPath ||
    plan.oldReceipt.installScope !== plan.intendedReceipt.installScope || !isTrustedInstallRepo(plan.oldReceipt.repo) || !isTrustedInstallRepo(plan.intendedReceipt.repo)) throw new Error("The in-place installation policy changed");
  if (typeof plan.oldReceiptText !== "string" || Buffer.byteLength(plan.oldReceiptText) > 64 * 1024 || receiptDigest(JSON.parse(plan.oldReceiptText)) !== receiptDigest(plan.oldReceipt)) throw new Error("Invalid exact receipt backup");
  if (canonicalDirectory(plan.stateDirectory) !== plan.stateDirectory || plan.backup !== join(plan.stateDirectory, "install-attempts", plan.nonce, "previous.app") || !/^[a-f0-9]{64}$/.test(plan.sourceDigest)) throw new Error("Invalid in-place recovery paths");
  if (plan.descriptor?.protocol !== 1 || plan.stagedBundle !== plan.descriptor.bundle || plan.stagedRevision !== plan.descriptor.revision || receiptDigest(plan.descriptor.receipt) !== receiptDigest(plan.intendedReceipt)) throw new Error("The accepted install descriptor changed");
  if (plan.intendedReceipt.installedCommit !== plan.targetIdentity.commit || plan.intendedReceipt.installedVersion !== plan.targetIdentity.version || plan.targetIdentity.protocol !== MIGRATION_PROTOCOL) throw new Error("The intended receipt does not match the prepared build");
  if (plan.oldReceipt.installedCommit ? plan.oldReceipt.installedCommit !== plan.sourceIdentity.commit : plan.oldReceipt.installedVersion !== plan.sourceIdentity.version) throw new Error("The installed app does not match its receipt");
  const problem = installDirectoryProblem(inspectInstallDirectory(dirname(plan.target)));
  if (problem) throw new Error(problem);
  if (resolve(plan.source) !== plan.source || (existsSync(plan.source) && realpathSync(plan.source) !== join(realpathSync(dirname(plan.source)), basename(plan.source))) ||
    resolve(plan.target) !== plan.target || !isManagedBundleName(basename(plan.target)) ||
    (existsSync(plan.target) && realpathSync(plan.target) !== join(realpathSync(dirname(plan.target)), basename(plan.target)))) throw new Error("The installation destination resolves to another app");
  return plan;
}

function receiptUnchanged(plan) {
  return plan.kind ? readFileSync(join(plan.stateDirectory, "install-receipt.json"), "utf8") === plan.oldReceiptText
    : receiptDigest(migrationReceipt(plan.stateDirectory)) === receiptDigest(plan.oldReceipt);
}

/** Keep the serialized descriptor and planned receipt together. Older relocation
 * journals have no descriptor; updating their receipt must not invent one. */
export function updateMigrationReceipt(plan, changes) {
  const receipt = {...plan.intendedReceipt, ...changes};
  const problem = validateReceipt(receipt);
  if (problem) throw new Error(problem);
  plan.intendedReceipt = receipt;
  if (plan.descriptor) plan.descriptor = {...plan.descriptor, receipt};
  return plan;
}

function ensureBackupDirectory(plan, exclusive = false) {
  const attempts = dirname(dirname(plan.backup));
  mkdirSync(attempts, {recursive: true, mode: 0o700});
  if (lstatSync(attempts).isSymbolicLink() || realpathSync(attempts) !== attempts) throw new Error("The backup store must be a real private directory");
  mkdirSync(dirname(plan.backup), {recursive: !exclusive, mode: 0o700});
  if (lstatSync(dirname(plan.backup)).isSymbolicLink() || realpathSync(dirname(plan.backup)) !== dirname(plan.backup)) throw new Error("The attempt backup directory changed");
}

function stageInPlaceTarget(plan, checkpoint) {
  validateStagedInstall(plan.descriptor);
  if (inspectBundle(plan.target).digest !== plan.sourceDigest) throw new Error("The installed app changed before backup");
  const bytes = inspectBundle(plan.target).bytes;
  requireInstallSpace([{path: plan.stateDirectory, bytes}, {path: dirname(plan.target), bytes: plan.descriptor.bytes + bytes}]);
  ensureBackupDirectory(plan, true);
  if (existsSync(plan.backup)) throw new Error("The attempt backup already exists");
  execFileSync("/bin/cp", [...BUNDLE_COPY_ARGUMENTS, plan.target, plan.backup], {timeout: 10 * 60 * 1000});
  if (inspectBundle(plan.backup).digest !== plan.sourceDigest || inspectBundle(plan.target).digest !== plan.sourceDigest) throw new Error("The recovery copy changed");
  checkpoint("source-backed-up");
  checkpoint("target-staging");
  const swap = stageInstallBundle(plan.descriptor);
  return swap.failedBundle ? {path: swap.failedBundle, pid: process.pid,
    revision: stagedBundleRevision(lstatSync(swap.failedBundle))} : null;
}

export function validateMigrationPlan(plan, policy) {
  if ((plan?.protocol === 2 && plan.kind === "in-place") || (plan?.protocol === 3 && plan.kind === "rename")) return validateInPlacePlan(plan);
  // Protocol 1 predates kind. Do not let relocation validation admit a plan
  // that execution would dispatch to the in-place transaction.
  if (!plan || plan.protocol !== MIGRATION_PROTOCOL || plan.kind !== undefined || !NONCE.test(plan.nonce ?? "")) throw new Error("Unsupported or invalid migration protocol.");
  if (validateReceipt(plan.oldReceipt) || validateReceipt(plan.intendedReceipt) || !isTrustedInstallRepo(plan.oldReceipt.repo)) throw new Error("Invalid migration receipts.");
  if (plan.oldReceipt.installScope !== undefined || plan.oldReceipt.appPath !== plan.source || plan.intendedReceipt.appPath !== plan.target || plan.intendedReceipt.installScope !== "user") throw new Error("Invalid migration installation policy.");
  if (!SHA.test(plan.sourceIdentity?.commit ?? "") || !SHA.test(plan.targetIdentity?.commit ?? "") || plan.targetIdentity.protocol !== MIGRATION_PROTOCOL || plan.sourceIdentity.protocol !== MIGRATION_PROTOCOL) throw new Error("Invalid migration build identities.");
  if (typeof plan.sourceIdentity.revision !== "string" || !plan.sourceIdentity.revision || plan.sourceIdentity.revision.length > 512) throw new Error("Invalid migration source revision.");
  if (plan.sourceIdentity.automatic !== true || typeof plan.targetIdentity.automatic !== "boolean" || (plan.oldReceipt.installedCommit ? plan.oldReceipt.installedCommit !== plan.sourceIdentity.commit : plan.oldReceipt.installedVersion !== plan.sourceIdentity.version)) throw new Error("The source identity does not match the eligible legacy receipt.");
  const sameRepository = plan.intendedReceipt.repo === plan.oldReceipt.repo || plan.intendedReceipt.repo === CANONICAL_REPO;
  if (plan.intendedReceipt.installedCommit !== plan.targetIdentity.commit || plan.intendedReceipt.installedVersion !== plan.targetIdentity.version || !sameRepository || (plan.intendedReceipt.kind !== "binary" && plan.intendedReceipt.sourceClone !== plan.oldReceipt.sourceClone)) throw new Error("The intended receipt does not match the prepared build.");
  if (typeof plan.stagedBundle !== "string" || resolve(plan.stagedBundle) !== plan.stagedBundle || typeof plan.stagedRevision !== "string") throw new Error("Invalid staged migration bundle.");
  if (plan.descriptor && (plan.descriptor.bundle !== plan.stagedBundle || plan.descriptor.revision !== plan.stagedRevision || receiptDigest(plan.descriptor.receipt) !== receiptDigest(plan.intendedReceipt))) throw new Error("The migration install descriptor changed");
  if (plan.intendedReceipt.kind === "binary" && !plan.descriptor) throw new Error("A binary migration requires its verified descriptor");
  validateMigrationPaths(plan, policy);
  return plan;
}

export function readMigrationJournal(stateDirectory, policy) {
  const path = join(stateDirectory, MIGRATION_JOURNAL);
  if (!existsSync(path)) return null;
  const journal = readMigrationJson(path);
  validateMigrationPlan(journal.plan, policy);
  const processRecord = (record) => record && Number.isInteger(record.pid) && record.pid > 0 && typeof record.identity === "string" && record.identity.length > 0 && record.identity.length < 8192;
  if (journal.plan.stateDirectory !== realpathSync(stateDirectory) || !MIGRATION_STAGES.includes(journal.stage) || !processRecord(journal.owner) || !["helper", "recovery"].includes(journal.ownerRole) || (journal.targetProcess !== null && !processRecord(journal.targetProcess)) || !validRepairs(journal.repairs)) throw new Error("Invalid migration journal.");
  if (journal.service !== undefined && !validServiceRecord(journal.service)) throw new Error("Invalid background service record in the migration journal.");
  const retained = journal.retainedSwap;
  if (retained !== undefined && retained !== null) {
    if (journal.plan.kind !== "in-place" || !Number.isSafeInteger(retained.pid) || retained.pid < 1 ||
      typeof retained.revision !== "string" || !retained.revision || retained.revision.length > 512) throw new Error("Invalid retained swap record.");
    const paths = stagingPaths({appsDir: dirname(journal.plan.target), pid: retained.pid});
    if (retained.path !== paths.previous && retained.path !== paths.failed) throw new Error("Invalid retained swap path.");
  }
  return journal;
}

/** A journal naming a job this product does not own, or a state it never writes, is refused rather than acted on. */
function validServiceRecord(service) {
  return service !== null && typeof service === "object" && SERVICE_STATES.includes(service.state) && Array.isArray(service.jobs) &&
    service.jobs.length <= SERVICE_LABELS.length && new Set(service.jobs).size === service.jobs.length &&
    service.jobs.every((label) => SERVICE_LABELS.includes(label));
}

const JOB_NAMES = {[DAEMON_LABEL]: "daemon", [FOREMAN_LABEL]: "Foreman"};
export const SERVICE_STOP_ADVICE = "Turn the background service off (Settings > Setup > Background service, or mctl service uninstall), retry the update, then turn it back on.";
const jobNames = (failures) => failures.map((failure) => `the background service ${JOB_NAMES[failure.label] ?? failure.label}`).join(" and ");

function persistJournal(journal) {
  atomicMigrationJson(join(journal.plan.stateDirectory, MIGRATION_JOURNAL), journal);
}

/**
 * The attempt's first stop: ask launchd which of the service's jobs are loaded, boot them out, and record them
 * durably BEFORE anything waits for the bundle or the daemon port. A job that will not stop is still recorded (the
 * rollback starts it again) and fails the attempt with a message that names it and says how to clear it.
 */
async function stopServiceFirst(journal, ports) {
  if (!ports.suspendService) return;
  // Scoped to the installation being replaced: a second managed copy under the same user keeps its own service.
  const { jobs, failures } = await ports.suspendService({ bundle: journal.plan.source });
  journal.service = { state: "stopped", jobs: [...jobs] };
  persistJournal(journal);
  ports.checkpoint?.("service-stopped");
  if (failures.length) throw new Error(`${jobNames(failures)} did not stop. ${SERVICE_STOP_ADVICE}`);
}

/**
 * Before a rollback waits on the bundle: stop what this attempt started from the new build, and only that. Never
 * asks launchd what is installed, so with no recorded job it asks nothing.
 */
async function stopServiceForRestore(journal, ports) {
  const service = journal.service;
  if (!service?.jobs.length || service.state !== "restarted-from-target" || !ports.stopService) return;
  const { failures } = await ports.stopService(service.jobs);
  if (failures.length) throw new Error(`${jobNames(failures)} did not stop. ${SERVICE_STOP_ADVICE}`);
  service.state = "stopped";
  persistJournal(journal);
}

/**
 * Start the recorded jobs from `appPath`. The state is written first: a crash after launchd has started a job but
 * before the record would leave a service running from a build nothing knew about. A refusal is reported and never
 * fails the attempt - the app attaches to the service and loads a job that is missing.
 */
async function startService(journal, ports, appPath, state, from) {
  const service = journal.service;
  if (!service?.jobs.length || !ports.resumeService) return;
  service.state = state;
  persistJournal(journal);
  const resumed = await ports.resumeService(service.jobs, appPath, from);
  for (const failure of resumed?.failures ?? []) ports.log?.(`could not start the background service job ${failure.label}: ${failure.message}`);
}

/** A committed attempt leaves a healthy service alone: only a job that is not loaded is loaded, from the new app. */
async function settleCommittedService(journal, ports) {
  const service = journal.service;
  if (!service?.jobs.length || !ports.resumeService) return;
  if (service.state === "stopped") return startService(journal, ports, journal.plan.target, "restarted-from-target", journal.plan.source);
  const resumed = await ports.resumeService(service.jobs, journal.plan.target, journal.plan.source);
  for (const failure of resumed?.failures ?? []) ports.log?.(`could not start the background service job ${failure.label}: ${failure.message}`);
}

function validRepairs(repairs) {
  return Array.isArray(repairs) && repairs.length <= 32 && repairs.every((item) => item && typeof item.id === "string" && item.id.length <= 80 && ["complete", "pending"].includes(item.status) && typeof item.message === "string" && item.message.length <= 500);
}

export function migrationIsCommitted(journal, receipt) {
  return receipt !== null && receiptDigest(receipt) === receiptDigest(journal.plan.intendedReceipt);
}

function markerPath(plan) {
  // Signed rename targets must stay byte-for-byte identical to the accepted archive.
  // Keep legacy protocol-1 ownership files readable at their original location.
  return plan.kind === "rename" ? join(dirname(plan.backup), "target-owner.json") : join(plan.target, ".mission-migration-owner.json");
}
function directoryIdentity(path) { const s = lstatSync(path); return `${s.dev}:${s.ino}`; }

function migrationTargetDirectoryIdentity(plan) {
  try {
    if (lstatSync(plan.target).isSymbolicLink()) return null;
    const marker = readMigrationJson(markerPath(plan));
    return marker.nonce === plan.nonce && marker.directory === directoryIdentity(plan.target) ? marker.directory : null;
  } catch { return null; }
}

export function ownsMigrationTarget(plan) {
  return migrationTargetDirectoryIdentity(plan) !== null;
}

/** Receipt-deferred entry at the existing bundle swap primitive. No installer CLI flag
 * can accidentally select it. An exclusive reservation prevents a foreign target from
 * being swapped out; only Contents is published into that attempt-owned directory. */
export function stageMigrationTarget(plan, { policy, checkpoint = () => {} } = {}) {
  validateMigrationPlan(plan, policy);
  const found = migrationBundleIdentity(plan.stagedBundle);
  if (!sameBuild(found, plan.targetIdentity) || found.revision !== plan.stagedRevision) throw new Error("The prepared migration bundle changed.");
  if (plan.descriptor) validateStagedInstall(plan.descriptor);
  mkdirSync(dirname(plan.target), { recursive: true, mode: 0o755 });
  validateMigrationPaths(plan, policy);
  mkdirSync(plan.target, { mode: 0o700 }); // EEXIST is always a blocker, including a symlink.
  atomicMigrationJson(markerPath(plan), { nonce: plan.nonce, directory: directoryIdentity(plan.target) });
  checkpoint("target-reserved");
  const staging = join(dirname(plan.target), `.mission-migration-${plan.nonce}`);
  mkdirSync(staging, { mode: 0o700 });
  const staged = join(staging, APP_BUNDLE_NAME);
  try {
    if (plan.descriptor) stageInstallBundle({...plan.descriptor, receipt: {...plan.intendedReceipt, appPath: staged}});
    else {
      // Previously serialized protocol-1 journals predate accepted descriptors.
      const swapped = replaceAppBundle({ sourceBundle: plan.stagedBundle, appPath: staged, appsDir: staging, pid: process.pid, sweep: () => [] });
      if (swapped.problem) throw new Error(swapped.problem);
    }
    if (!sameBuild(migrationBundleIdentity(staged), plan.targetIdentity) || (!sameBuild(migrationBundleIdentity(plan.stagedBundle), plan.targetIdentity) || migrationBundleIdentity(plan.stagedBundle).revision !== plan.stagedRevision)) throw new Error("The copied migration build changed.");
    if (!ownsMigrationTarget(plan)) throw new Error("The migration destination was replaced while staging.");
    renameSync(join(staged, "Contents"), join(plan.target, "Contents"));
    checkpoint("target-published");
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function validateMigrationTarget(plan) {
  if (plan.kind) {
    if (plan.kind === "rename" && !ownsMigrationTarget(plan)) throw new Error("The renamed app reservation changed");
    if (inspectBundle(plan.target).digest !== plan.descriptor.digest) throw new Error("The installed transaction target changed");
    return;
  }
  if (!ownsMigrationTarget(plan) || !sameBuild(migrationBundleIdentity(plan.target), plan.targetIdentity)) throw new Error("The personal migration target is missing or changed. Reinstall the personal app to recover.");
  if (plan.intendedReceipt.kind === "binary") verifyBinaryBuild(plan.target, plan.intendedReceipt, plan.descriptor.publisher);
}

export function migrationReceipt(stateDirectory) {
  const receipt = readMigrationJson(join(stateDirectory, "install-receipt.json"));
  if (validateReceipt(receipt)) throw new Error("The install receipt is invalid.");
  return receipt;
}

const localOwners = new Set();
function acquireMigrationOwnership(stateDirectory, lock) {
  const directory = join(realpathSync(stateDirectory), HELPER_LOCK_DIR_NAME);
  if (localOwners.has(directory)) throw new Error("Another update or install is in progress. Retry after it finishes.");
  localOwners.add(directory);
  let claim;
  const release = () => {
    try { if (claim?.ok) releaseHelperLock(directory, claim.entryName, lock); }
    finally { localOwners.delete(directory); }
  };
  try {
    claim = acquireHelperLock(directory, lock);
    if (!claim.ok) throw new Error("Another update or install is in progress. Retry after it finishes.");
    return { owner: { pid: lock.pid, identity: lock.identity(lock.pid) }, release };
  } catch (error) {
    release();
    throw error;
  }
}

export async function withMigrationLock(stateDirectory, action, lock = realHelperLockOperations()) {
  const ownership = acquireMigrationOwnership(stateDirectory, lock);
  try { return await action(ownership.owner); }
  finally { ownership.release(); }
}

/** Synchronous marker retirement shares helper exclusion and the app's local-owner guard. */
export function withMigrationLockSync(stateDirectory, action, lock = realHelperLockOperations()) {
  const ownership = acquireMigrationOwnership(stateDirectory, lock);
  try { return action(ownership.owner); }
  finally { ownership.release(); }
}

/** Normal managed installers share the receipt lock. Old helpers already hold it and
 * launch the installer as their direct child: recognize that verified parent claim so
 * their unchanged argv stays compatible. Pending migration never delegates a writer. */
export function claimInstallReceiptWriter(stateDirectory) {
  const ops = realHelperLockOperations();
  const directory = join(stateDirectory, HELPER_LOCK_DIR_NAME);
  ops.ensureDirectory(directory);
  const parentClaim = ops.list(directory).some((name) => {
    if (!parseClaimEntryName(name)) return false;
    const entry = ops.readEntry(directory, name);
    return entry?.pid === process.ppid && entry.identity && entry.identity === ops.identity(process.ppid);
  });
  let release = () => {};
  if (!parentClaim) {
    const claim = acquireHelperLock(directory, ops);
    if (!claim.ok) throw new Error("Another update or install is in progress.");
    release = () => releaseHelperLock(directory, claim.entryName, ops);
  }
  try {
    // Read only after ownership: a migration may have committed while we acquired it.
    const pending = readMigrationJournal(stateDirectory);
    if (pending && !["restored", "complete"].includes(pending.stage)) throw new Error("Finish or recover the pending personal installation before running another installer.");
    if (pending) {
      rmSync(join(stateDirectory, MIGRATION_JOURNAL), { force: true });
      rmSync(join(stateDirectory, MIGRATION_ACK), { force: true });
      // Only the in-place update publishes through private siblings; every other transaction
      // removes its one record, as it always did.
      if (pending.plan?.kind === "in-place") removeLaunchRecords(stateDirectory);
      else rmSync(join(stateDirectory, MIGRATION_LAUNCH), { force: true });
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export function keepSystemInstallation(plan) {
  return withMigrationLock(plan.stateDirectory, () => {
    validateMigrationPlan(plan);
    const pending = readMigrationJournal(plan.stateDirectory);
    if (pending && !["complete", "restored"].includes(pending.stage)) throw new Error("Finish migration recovery before changing installation policy.");
    if (receiptDigest(migrationReceipt(plan.stateDirectory)) !== receiptDigest(plan.oldReceipt)) throw new Error("The receipt changed. Check for updates again before choosing the installation location.");
    const staged = migrationBundleIdentity(plan.stagedBundle);
    if (!sameBuild(staged, plan.targetIdentity) || staged.revision !== plan.stagedRevision) throw new Error("The prepared update changed. Prepare it again before changing installation policy.");
    const receipt = { ...plan.oldReceipt, installScope: "system" };
    atomicMigrationJson(join(plan.stateDirectory, "install-receipt.json"), receipt);
    return receipt;
  });
}

/** Injectable OS ports keep crash-boundary tests on the real journal and receipt. */
export async function runMigration(plan, ports, { policy, lock } = {}) {
  return withMigrationLock(plan.stateDirectory, async (owner) => {
    validateMigrationPlan(plan, policy);
    if (!owner.identity) throw new Error("Could not identify the migration helper.");
    if (!receiptUnchanged(plan) || !sameSourceBundle(plan)) throw new Error("The system installation changed before the migration took ownership.");
    const previous = readMigrationJournal(plan.stateDirectory, policy);
    if (previous && previous.stage !== "restored" && previous.stage !== "complete") throw new Error("An earlier migration needs recovery before another update.");
    if (plan.kind !== "in-place" && lstatSync(plan.target, { throwIfNoEntry: false })) throw new Error("The personal migration destination is occupied.");
    if (plan.kind) validateStagedInstall(plan.descriptor);
    if (plan.kind === "in-place") removeLaunchRecords(plan.stateDirectory);
    else rmSync(join(plan.stateDirectory, MIGRATION_LAUNCH), {force: true});
    const journal = { plan, owner, ownerRole: "helper", stage: "prepared", repairs: [], inventory: ports.inventory, targetProcess: null };
    const publish = (stage) => {
      journal.stage = stage;
      atomicMigrationJson(join(plan.stateDirectory, MIGRATION_JOURNAL), journal);
      ports.checkpoint?.(stage);
    };
    publish("prepared");
    try {
      await ports.helperReady?.(journal);
      await ports.waitForParent();
      // The app is gone. The service's jobs run from inside the bundle and launchd keeps them alive, so neither
      // wait below can succeed until they are stopped.
      await stopServiceFirst(journal, ports);
      await ports.waitForBundle?.();
      await ports.waitForDaemonExit(journal);
      // The one step of the new build that can fail on this machine's data, while the previous app
      // is still installed and the schema still its own. After commitment there is no way back.
      await ports.prepareDatabase?.(plan);
      ports.checkpoint?.("database-prepared");
      if (plan.kind === "in-place") journal.retainedSwap = stageInPlaceTarget(plan, publish);
      else if (plan.kind === "rename") stageRenameTarget(plan, publish);
      else stageMigrationTarget(plan, { policy, checkpoint: ports.checkpoint });
      publish("target-staged");
      // A crash after spawning but before recording the PID must never look like
      // an attempt that did not launch. The target also publishes its own identity.
      validateMigrationTarget(plan);
      // In an in-place update, every check that can refuse the launch runs before the launch is
      // recorded as intended, so a refusal leaves `target-staged` with nothing spawned. Recovery
      // still proves that, with the same launch scan it runs at `target-launching`, before it
      // restores. Every other transaction keeps its checks after the launch is recorded, and with
      // them its refusal to restore without a launch record.
      if (plan.kind === "in-place") await ports.prepareTargetLaunch?.(plan);
      publish("target-launching");
      if (plan.kind !== "in-place") await ports.prepareTargetLaunch?.(plan);
      journal.targetProcess = await ports.launchTarget(plan);
      ports.checkpoint?.("target-launched");
      publish("target-staged");
      await ports.waitForReady(journal);
      validateMigrationTarget(plan);
      publish("target-ready");
      if (!receiptUnchanged(plan)) throw new Error("The install receipt changed before migration commitment.");
      writeReceipt(plan.intendedReceipt, join(plan.stateDirectory, "install-receipt.json"));
      ports.checkpoint?.("receipt-renamed");
      publish("receipt-committed");
      if (plan.kind === "rename") retireRenameSource(plan);
      // Only now: the service's daemon migrates the database as it starts, and a rollback after that
      // would leave the previous build with a schema it refuses to open. The app is still waiting for
      // this helper to exit, so it attaches to the service rather than starting a daemon of its own.
      // It also loads a job that is missing, so a failure here is not the update's.
      try { await startService(journal, ports, plan.target, "restarted-from-target", plan.source); }
      catch (error) { ports.log?.(`could not start the background service: ${String(error?.message ?? error)}`); }
      // The target waits until this helper releases the lock before taking repair ownership.
      return { committed: true, journal };
    } catch (error) {
      // A crash injection deliberately models process death, including no finally cleanup.
      if (error?.migrationCrash) throw error;
      let receipt;
      try { receipt = migrationReceipt(plan.stateDirectory); }
      catch (receiptError) {
        // An unreadable receipt proves neither commitment nor non-commitment.
        // Preserve both runtimes and record a safe outcome instead of restoring.
        const message = recordMigrationRecoveryFailure(journal, "Migration failed and the installation receipt could not be read. Commitment could not be verified.");
        return { committed: false, journal, error: message,
          diagnostic: `${String(error?.message ?? error)} Receipt read failed: ${String(receiptError?.message ?? receiptError)}` };
      }
      if (migrationIsCommitted(journal, receipt)) {
        journal.repairs = [{ id: "startup", status: "pending", message: "The personal installation committed. Reopen it to finish startup and integration repair." }];
        publish("repair-required");
        return { committed: true, journal, error: String(error.message ?? error) };
      }
      journal.failure = sanitizeDiagnostic(String(error.message ?? error));
      try { atomicMigrationJson(join(plan.stateDirectory, MIGRATION_JOURNAL), journal); }
      catch { /* Diagnostics must not prevent rollback; restoration still writes durable state. */ }
      try { await restoreMigration(journal, ports, policy, error); }
      catch (recoveryError) {
        // The previous app was never replaced (the bundle never emptied, a job would not stop): it must not be left
        // without the service this attempt took away from it.
        await restartServiceFromUntouchedSource(journal, ports);
        const message = recordMigrationRecoveryFailure(journal, `${String(error.message ?? error)} Recovery failed: ${String(recoveryError.message ?? recoveryError)}`);
        return {committed: false, journal, error: message};
      }
      return { committed: false, journal, error: String(error.message ?? error) };
    }
  }, lock);
}

async function restartServiceFromUntouchedSource(journal, ports) {
  try {
    if (journal.service?.state === "stopped" && existsSync(journal.plan.source) && sameSourceBundle(journal.plan)) {
      await startService(journal, ports, journal.plan.source, "restarted-from-source", journal.plan.target);
    }
  } catch { /* The app loads a missing job when it opens. */ }
}

function recordMigrationRecoveryFailure(journal, message) {
  // In place there is one installation and its recovery copy, not two.
  const inspect = journal.plan.kind === "in-place" ? "inspect the installed app and its recovery copy" : "inspect both installations";
  message = `${message} Manual recovery is required; ${inspect} before retrying.`.slice(0, 2000);
  try {
    atomicMigrationJson(join(journal.plan.stateDirectory, "update-outcome.json"), {
      schema: 1, result: "failure", targetVersion: journal.plan.targetIdentity.version,
      recordedAt: new Date().toISOString(), message,
    });
  } catch (error) {
    message += ` The failure outcome could not be saved: ${String(error.message ?? error)}`;
  }
  return message;
}

/**
 * The rollback sentence a person reads, carrying what stopped the attempt.
 *
 * "The update did not commit" on its own is the outcome that gave nobody anything to act on:
 * the helper knew the blocking pid and why, and dropped both on the way to the dialog. The
 * cause is the attempt's own error text, passed through the helper's redaction policy
 * (`sanitizeDiagnostic`) because it is persisted and shown: a filesystem or child-process error
 * can carry a home path, a URL or a token. That policy also bounds it at 500 characters.
 */
export function migrationRollbackMessage(lead, cause, tail) {
  const reason = cause === undefined || cause === null ? "" : sanitizeDiagnostic(String(cause?.message ?? cause).trim()).trim();
  return [lead, reason && (/[.!?]$/.test(reason) ? reason : `${reason}.`), tail].filter(Boolean).join(" ");
}

export async function restoreMigration(journal, ports, policy, cause = journal.failure) {
  if (journal.plan.kind === "in-place") return restoreInPlace(journal, ports, cause);
  if (journal.plan.kind === "rename") return restoreRename(journal, ports, cause);
  const { plan } = journal;
  validateMigrationPlan(plan, policy);
  if (receiptDigest(migrationReceipt(plan.stateDirectory)) !== receiptDigest(plan.oldReceipt)) throw new Error("The receipt changed. Recovery left both bundles untouched; inspect the installation before retrying.");
  requireUnchangedSource(plan);
  // The port must prove PID plus start/command identity before signalling anything.
  await stopServiceForRestore(journal, ports);
  await ports.stopTarget(journal);
  requireUnchangedSource(plan);
  if (ownsMigrationTarget(plan)) rmSync(plan.target, { recursive: true, force: true });
  journal.stage = "restored";
  journal.repairs = [];
  journal.inventory = null;
  atomicMigrationJson(join(plan.stateDirectory, MIGRATION_JOURNAL), journal);
  atomicMigrationJson(join(plan.stateDirectory, "update-outcome.json"), {
    schema: 1, result: "failure", targetVersion: plan.targetIdentity.version,
    recordedAt: new Date().toISOString(),
    message: migrationRollbackMessage("The personal installation did not commit.", cause, "The retained system app and previous receipt are unchanged. Check the update log, then prepare the update again."),
  });
  requireUnchangedSource(plan);
  await startService(journal, ports, plan.source, "restarted-from-source", plan.target);
  await ports.launchSource(plan.source);
}

async function restoreInPlace(journal, ports, cause) {
  const {plan} = journal;
  validateMigrationPlan(plan);
  if (!receiptUnchanged(plan)) throw new Error("The receipt changed; recovery preserved all material");
  await stopServiceForRestore(journal, ports);
  await ports.stopTarget(journal);
  let current = null;
  try { current = inspectBundle(plan.target).digest; } catch { /* Interrupted rename may leave no destination. */ }
  if (current !== plan.sourceDigest) {
    if (current !== null && current !== plan.descriptor.digest) throw new Error("The destination changed; recovery will not overwrite another installation");
    if (inspectBundle(plan.backup).digest !== plan.sourceDigest) throw new Error("The retained app changed; recovery cannot proceed");
    const restored = replaceAppBundle({sourceBundle: plan.backup, appPath: plan.target, appsDir: dirname(plan.target),
      pid: process.pid, keepPrevious: true, prompt: RESTORE_AUTHORIZATION_PROMPT, sweep: () => []});
    if (restored.problem) throw new Error(restored.problem);
  }
  if (inspectBundle(plan.target).digest !== plan.sourceDigest || !receiptUnchanged(plan)) throw new Error("Recovery verification failed");
  journal.stage = "restored";
  atomicMigrationJson(join(plan.stateDirectory, MIGRATION_JOURNAL), journal);
  const outcome = {schema: 1, result: "failure",
    targetVersion: plan.targetIdentity.version, recordedAt: new Date().toISOString(),
    message: migrationRollbackMessage("The update did not commit.", cause, "The previous app and exact installation receipt were preserved.")};
  atomicMigrationJson(join(plan.stateDirectory, "update-outcome.json"), outcome);
  // The restored app's service starts while the journal can still record it, and before the app reopens.
  await startService(journal, ports, plan.source, "restarted-from-source", plan.target);
  // Older apps cannot parse protocol 2. Archive only after verified restoration and
  // durable outcome, before launching the old reader. Keep backup and diagnostics.
  ensureBackupDirectory(plan);
  renameSync(join(plan.stateDirectory, MIGRATION_JOURNAL), join(dirname(plan.backup), "restored-journal.json"));
  rmSync(join(plan.stateDirectory, MIGRATION_ACK), {force: true});
  removeLaunchRecords(plan.stateDirectory);
  await relaunchRestored(journal, ports, outcome);
}

/**
 * Reopen the app an in-place rollback just restored and verified, after its outcome is durable.
 *
 * The restore is the recovery; this reopen is a courtesy to the person waiting. A reopen that
 * fails therefore leaves the restore's outcome standing, adds why the app did not reopen and asks
 * the person to open it, and is never reported as a failed recovery: "Manual recovery is required"
 * on an installation that was already restored and healthy sent the operator to repair nothing.
 */
async function relaunchRestored(journal, ports, outcome) {
  try { await ports.launchSource(journal.plan.source, {inPlace: true}); }
  catch (error) {
    const reason = sanitizeDiagnostic(String(error?.message ?? error)).trim().replace(/[.!?]$/, "");
    ports.log?.(`restored the previous app but could not reopen it: ${reason}`);
    try {
      atomicMigrationJson(join(journal.plan.stateDirectory, "update-outcome.json"), {...outcome,
        message: `${outcome.message} Mission Control could not reopen it automatically (${reason}). Open Mission Control to continue.`});
    } catch { /* The restore's own outcome is already durable. */ }
  }
}

/** Recovery and post-start repair explicitly acquire the same lock after the helper exits. */
export async function recoverMigration(stateDirectory, ports, { policy, lock } = {}) {
  return withMigrationLock(stateDirectory, async (owner) => {
    const journal = readMigrationJournal(stateDirectory, policy);
    if (!journal || journal.stage === "restored" || journal.stage === "complete") return journal;
    if (!owner.identity) throw new Error("Could not identify the recovery owner.");
    await ports.helperReady?.(journal);
    await ports.waitForParent?.();
    const committed = migrationIsCommitted(journal, migrationReceipt(stateDirectory));
    // An attempt that did not commit stops what it started from the new build before anything waits on the bundle.
    // A committed one leaves its running service alone.
    if (!committed) {
      try { await stopServiceForRestore(journal, ports); }
      catch (error) { throw new Error(recordMigrationRecoveryFailure(journal, `Recovery failed: ${String(error.message ?? error)}`)); }
    }
    await ports.waitForBundle?.();
    await ports.waitForDaemonExit?.(journal);
    if (!committed) {
      if (["receipt-committed", "repair-required"].includes(journal.stage)) throw new Error("The committed personal receipt changed. Reinstall the personal app; do not restore the older system runtime.");
      try { await restoreMigration(journal, ports, policy); }
      catch (error) { throw new Error(recordMigrationRecoveryFailure(journal, `Recovery failed: ${String(error.message ?? error)}`)); }
      return journal;
    }
    validateMigrationTarget(journal.plan);
    if (journal.plan.kind === "rename") retireRenameSource(journal.plan);
    await settleCommittedService(journal, ports);
    journal.owner = owner;
    journal.ownerRole = "recovery";
    journal.stage = journal.plan.kind === "in-place" ? "complete" : "receipt-committed";
    if (journal.plan.kind) {
      atomicMigrationJson(join(stateDirectory, "update-outcome.json"), {schema: 1, result: "success",
        targetVersion: journal.plan.targetIdentity.version, recordedAt: new Date().toISOString()});
    }
    atomicMigrationJson(join(stateDirectory, MIGRATION_JOURNAL), journal);
    return journal;
  }, lock);
}

export async function repairMigration(stateDirectory, repair, { policy, lock } = {}) {
  return withMigrationLock(stateDirectory, async (owner) => {
    const journal = readMigrationJournal(stateDirectory, policy);
    if (!journal || journal.stage === "complete" || journal.stage === "restored") return journal;
    if (!migrationIsCommitted(journal, migrationReceipt(stateDirectory))) throw new Error("The personal receipt changed; repair was not started.");
    validateMigrationTarget(journal.plan);
    if (journal.plan.kind === "rename") retireRenameSource(journal.plan);
    journal.owner = owner;
    journal.ownerRole = "recovery";
    journal.stage = "repair-required";
    atomicMigrationJson(join(stateDirectory, MIGRATION_JOURNAL), journal);
    journal.repairs = await repair(journal);
    if (!validRepairs(journal.repairs)) throw new Error("Invalid integration repair results.");
    journal.stage = journal.repairs.every((r) => r.status === "complete") ? "complete" : "repair-required";
    if (journal.stage === "complete") journal.inventory = null;
    atomicMigrationJson(join(stateDirectory, MIGRATION_JOURNAL), journal);
    return journal;
  }, lock);
}

function stageRenameTarget(plan, checkpoint) {
  validateStagedInstall(plan.descriptor);
  if (!sameSourceBundle(plan) || inspectBundle(plan.source).digest !== plan.sourceDigest) throw new Error("The old app changed before migration");
  const sourceBytes = inspectBundle(plan.source).bytes;
  requireInstallSpace([{path: plan.stateDirectory, bytes: sourceBytes}, {path: dirname(plan.target), bytes: plan.descriptor.bytes}]);
  ensureBackupDirectory(plan, true);
  execFileSync("/bin/cp", [...BUNDLE_COPY_ARGUMENTS, plan.source, plan.backup], {timeout: 600_000});
  if (inspectBundle(plan.backup).digest !== plan.sourceDigest) throw new Error("The old-name recovery copy changed");
  checkpoint("source-backed-up");
  const staging = reserveRenamedApp(plan.target);
  const staged = join(staging, APP_BUNDLE_NAME);
  try {
    checkpoint("target-staging");
    // Preserve quarantine, modes and framework links entirely within our private
    // directory. A changed public name is never a copy or chmod destination.
    execFileSync("/bin/cp", [...BUNDLE_COPY_ARGUMENTS, plan.stagedBundle, staged], {timeout: 600_000});
    if (inspectBundle(staged).digest !== plan.descriptor.digest) throw new Error("The private rename target changed while copying");
    const identity = directoryIdentity(staged);
    // Persist ownership BEFORE publication: the atomic move keeps dev:ino, so a
    // crash immediately after it still leaves an identifiable recovery target.
    atomicMigrationJson(markerPath(plan), {nonce: plan.nonce, directory: identity});
    publishRenamedApp(staged, plan.target, identity);
    validateMigrationTarget(plan);
  } finally {
    // Only private attempt material remains here, never a displaced public app.
    // A protected system parent can require authorization to remove even this
    // account's empty directory. Housekeeping must not undo publication or mask
    // its original failure. Retain and report it without another prompt.
    try { rmSync(staging, {recursive: true, force: true}); }
    catch (error) { console.warn(`Private app staging remains at ${staging}; inspect it before manual removal: ${error.message}`); }
  }
}

function retireRenameSource(plan) {
  if (!existsSync(plan.source)) return;
  const expectedIdentity = directoryIdentity(plan.source);
  if (inspectBundle(plan.backup).digest !== plan.sourceDigest || !sameSourceBundle(plan) || inspectBundle(plan.source).digest !== plan.sourceDigest) throw new Error("The old-name app changed. Keep the committed renamed app and inspect the retained source manually.");
  removeRenamedBundle(plan.source, expectedIdentity);
}

async function restoreRename(journal, ports, cause) {
  const {plan} = journal;
  validateMigrationPlan(plan);
  if (!receiptUnchanged(plan) || !sameSourceBundle(plan) || inspectBundle(plan.source).digest !== plan.sourceDigest) throw new Error("The old-name installation changed; recovery preserved both apps");
  await stopServiceForRestore(journal, ports);
  await ports.stopTarget(journal);
  if (lstatSync(plan.target, {throwIfNoEntry: false})) {
    const expectedIdentity = migrationTargetDirectoryIdentity(plan);
    if (expectedIdentity === null) throw new Error("The rename destination is no longer owned by this attempt");
    removeRenamedBundle(plan.target, expectedIdentity);
  }
  journal.stage = "restored";
  atomicMigrationJson(join(plan.stateDirectory, MIGRATION_JOURNAL), journal);
  atomicMigrationJson(join(plan.stateDirectory, "update-outcome.json"), {schema: 1, result: "failure",
    targetVersion: plan.targetIdentity.version, recordedAt: new Date().toISOString(),
    message: migrationRollbackMessage("The app-name migration did not commit.", cause, "The previous app and exact receipt are unchanged.")});
  await startService(journal, ports, plan.source, "restarted-from-source", plan.target);
  ensureBackupDirectory(plan);
  renameSync(join(plan.stateDirectory, MIGRATION_JOURNAL), join(dirname(plan.backup), "restored-journal.json"));
  rmSync(join(plan.stateDirectory, MIGRATION_ACK), {force: true});
  rmSync(join(plan.stateDirectory, MIGRATION_LAUNCH), {force: true});
  await ports.launchSource(plan.source);
}
