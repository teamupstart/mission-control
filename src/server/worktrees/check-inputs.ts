import { createHash } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import { Worker } from "node:worker_threads";
import { resolveOwnedRuntime } from "@shared/owned-runtime.mjs";
import { executableLocator } from "../executables/locator.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { currentOwnedRuntime } from "../owned-runtime.ts";
import { nativeStateLockAddonPath } from "../state-ownership-native.ts";
import { describeCommandFailure, run } from "../util/exec.ts";
import { FsGate } from "../util/fs-gate.ts";

const NODE_MODULES = "node_modules";
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_SHIPPED_FILE_BYTES = 1024 * 1024;
const NESTED_WALK_MAX_ENTRIES = 50_000;
const NESTED_WALK_TIMEOUT_MS = 15_000;
const GIT_SCAN_TIMEOUT_MS = 15_000;
const GIT_SCAN_MAX_BYTES = 1024 * 1024;
// Includes the filesystem root and all held ancestors. Native enumeration uses one more.
const NESTED_WALK_MAX_HELD_DIRECTORIES = 32;
// Each pool can hold one scan worker. Each scan type leaves room for another pool beside a stall.
const nestedWalkGate = new FsGate(2);
const shippedReadGate = new FsGate(2);
const poolScanGates = new Map<string, { gate: FsGate; users: number }>();
// Checkout probes and launchers have independent admission from shaping and nested walks.
// Two slots let a healthy checkout proceed past one mount that never answers.
const checkoutScanGate = new FsGate(2);

const ENTER_AND_SCAN = `
const { closeSync, statSync, writeSync } = require("node:fs");
const [checkout, git, mode] = process.argv.slice(1);
if (mode) {
  require(checkout).enterCheckoutDirectory(3);
  closeSync(3);
} else {
  process.chdir(checkout);
}
const { dev, ino } = statSync(".", { bigint: true });
writeSync(1, String(dev) + ":" + String(ino) + String.fromCharCode(10));
delete process.env.ELECTRON_RUN_AS_NODE;
const nested = ["--git-dir=.git", "--work-tree=."];
let args;
if (mode === "git-dir") args = [...nested, "rev-parse", "--absolute-git-dir"];
else if (mode === "index-path") args = [...nested, "rev-parse", "--path-format=absolute", "--git-path", "index"];
else if (mode === "shared-index-path") args = [...nested, "rev-parse", "--path-format=absolute", "--shared-index-path"];
else if (mode === "cached") args = [...nested, "ls-files", "--cached", "-z", "--", "*.go"];
else args = ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", "*.go"];
process.execve(git, [git, "-C", ".", ...args], process.env);
`;
type CheckoutIdentity = { dev: bigint; ino: bigint };
type FileStamp = CheckoutIdentity & { ctimeNs: bigint; mtimeNs: bigint; size: bigint };
type DirectoryProof = { path: Uint8Array; stamp: FileStamp; children: DirectoryProof[] };
type IndexFileProof = { path: string; identity: (FileStamp & { digest: string }) | null };
type GitMetadataProof = {
  marker: (CheckoutIdentity & { kind: "directory" }) | (FileStamp & { kind: "pointer"; digest: string });
  directory: CheckoutIdentity & { path: string };
};
type IndexProof = {
  path: Uint8Array; stamp: FileStamp; tracked: string[];
  indexFiles: IndexFileProof[]; metadata: GitMetadataProof;
};
type NestedWalkResult = { files: Uint8Array[]; directories: DirectoryProof[]; indexes: IndexProof[] };
type ShippedPackageProof = {
  root: string;
  stamp: FileStamp;
  manifest: FileStamp;
  files: Array<{ inner: string; stamp: FileStamp }>;
};
/**
 * Go files one published version of a Node package ships: each path inside the package, with
 * the SHA-256 of its bytes in that version's registry tarball.
 */
export interface ShippedNodePackageGo {
  name: string;
  version: string;
  files: Readonly<Record<string, string>>;
}

/**
 * The Go sources published Node packages ship, pinned by package name, exact version, path
 * inside the package and content digest, as read from each version's registry tarball
 * (`npm pack <name>@<version>`, then `shasum -a 256` over each extracted `.go` file). Being inside
 * a package directory proves nothing about a file, and neither does a listed path: leftover work
 * can be written beside shipped sources or over them. Only an exact listed file with its
 * tarball bytes, under a manifest declaring that name and version, is exempt. Anything else,
 * including a newer version of a listed package, still quarantines the slot and is named in the
 * diagnostic; add its version here once its tarball confirms the files and digests.
 */
export const SHIPPED_NODE_PACKAGE_GO: readonly ShippedNodePackageGo[] = [
  // `cdk init` project templates.
  { name: "aws-cdk", version: "2.1149.0", files: {
    "lib/init-templates/app/go/%name%.template.go": "d4e345953501f3e03852c8abc835692712afc6a93e523e90a19dc425a70e2b2b",
    "lib/init-templates/app/go/%name%_test.template.go": "076613b780ef4d0d25c736439c19cc960a3fcc6059300d94ae8e5c984595a3ce",
    "lib/init-templates/sample-app/go/%name%.template.go": "cf6cb520827c2476972116a9726edef3ae6cec8878b30c1e1e8e56a3d9da5ff3",
    "lib/init-templates/sample-app/go/%name%_test.template.go": "38e2ac3721c091fea28d7a7e431b9d1f7299865e75e4d89bbea036f8777b402d",
  } },
  // The Go port of the library.
  { name: "flatted", version: "3.4.4", files: {
    "golang/pkg/flatted/flatted.go": "2621b9b28c0c4a6696da0f4b006d6c3c93acd103b3cc7a4d7d361bcf668ef3b1",
  } },
];

/**
 * Where a repository-relative path sits inside an installed Node package, as named by its
 * innermost `node_modules` segment: the package directory (`node_modules/<name>` or
 * `node_modules/@<scope>/<name>`), the package name, and the path inside the package. Null
 * when the path is not below such a directory. This only parses the path; the package's own
 * manifest must still confirm the name.
 */
export function nodePackageLocation(relativePath: string): { root: string; name: string; inner: string } | null {
  const segments = relativePath.split("/");
  const index = segments.lastIndexOf(NODE_MODULES);
  if (index < 0) return null;
  const width = segments[index + 1]?.startsWith("@") ? 2 : 1;
  // The package directory, then at least the file itself, must follow `node_modules`.
  if (index + width >= segments.length - 1) return null;
  const root = segments.slice(0, index + 1 + width);
  if (!root.every((segment) => segment !== "" && segment !== "." && segment !== "..")) return null;
  return {
    root: root.join("/"),
    name: segments.slice(index + 1, index + 1 + width).join("/"),
    inner: segments.slice(index + 1 + width).join("/"),
  };
}

interface ShippedPackageCandidates {
  root: string;
  name: string;
  files: Array<{ inner: string; pins: Array<{ version: string; digest: string }> }>;
}

/** Send only pinned paths to the worker; it verifies each package through one held directory. */
function shippedCandidates(paths: readonly (string | null)[], shipped: readonly ShippedNodePackageGo[]) {
  const packages = new Map<string, ShippedPackageCandidates>();
  for (const path of paths) {
    if (path === null) continue;
    const location = nodePackageLocation(path);
    if (!location) continue;
    const { root, name, inner } = location;
    const pins = shipped.filter((entry) => entry.name === name && Object.hasOwn(entry.files, inner))
      .map(({ version, files }) => ({ version, digest: files[inner]! }));
    if (pins.length === 0) continue;
    let pkg = packages.get(root);
    if (!pkg) {
      pkg = { root, name, files: [] };
      packages.set(root, pkg);
    }
    pkg.files.push({ inner, pins });
  }
  return [...packages.values()];
}

interface NestedWalkOptions {
  poolId?: string;
  maxEntries?: number;
  timeoutMs?: number;
  workerUrl?: URL;
  shippedWorkerUrl?: URL;
  identityWorkerUrl?: URL;
}

class NestedWalkCapacityError extends Error {}

async function acquirePoolScan(poolKey: string, gate: FsGate, signal: AbortSignal): Promise<() => void> {
  let admission = poolScanGates.get(poolKey);
  if (!admission) {
    admission = { gate: new FsGate(), users: 0 };
    poolScanGates.set(poolKey, admission);
  }
  const pool = admission;
  pool.users++;
  let releasePool: (() => void) | undefined;
  const leavePool = () => {
    releasePool?.();
    if (--pool.users === 0) poolScanGates.delete(poolKey);
  };
  try {
    // A second caller from this pool must wait without tying up a daemon-wide permit.
    releasePool = await pool.gate.acquire(signal);
    const releaseGlobal = await gate.acquire(signal);
    return () => {
      releaseGlobal();
      leavePool();
    };
  } catch (error) {
    leavePool();
    throw error;
  }
}

async function withScanFilesystemBudget<T>(
  timeoutMs: number,
  operation: string,
  work: (checkDeadline: () => number, signal: AbortSignal) => Promise<T>,
  gate: FsGate,
  poolKey?: string,
): Promise<T> {
  const capacity = gate === nestedWalkGate ? "nested repository scan capacity"
    : gate === shippedReadGate ? "shipped-file verification capacity" : "checkout scan capacity";
  const capacityError = new NestedWalkCapacityError(
    `timed out waiting for ${capacity}. Retry after the active filesystem operation clears.`,
  );
  const admission = new AbortController();
  const admissionDeadline = performance.now() + timeoutMs;
  const admissionTimer = setTimeout(() => admission.abort(), timeoutMs);
  let release: () => void;
  try {
    release = poolKey === undefined
      ? await gate.acquire(admission.signal)
      : await acquirePoolScan(poolKey, gate, admission.signal);
  } catch (error) {
    throw admission.signal.aborted ? capacityError : error;
  } finally {
    clearTimeout(admissionTimer);
  }
  if (performance.now() >= admissionDeadline) {
    release();
    throw capacityError;
  }

  const deadline = performance.now() + timeoutMs;
  const timeoutError = new Error(`${operation} exceeded its time limit`);
  const running = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(timeoutError);
      running.abort();
    }, timeoutMs);
  });
  const checkDeadline = () => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw timeoutError;
    return Math.ceil(remaining);
  };
  const task = (async () => {
    try {
      const result = await work(checkDeadline, running.signal);
      checkDeadline();
      return result;
    } finally {
      // Hold admission until the operation itself unwinds, even after the caller times out.
      release();
    }
  })();
  try {
    return await Promise.race([task, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** These workers use synchronous I/O on their own threads, outside libuv's shared pool. */
function runScanWorker<T>(
  workerUrl: URL | undefined,
  workerData: Record<string, unknown>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl ?? new URL("./pooled-check-walk-worker.mjs", import.meta.url), {
      execArgv: [],
      // openat descriptors are native; the worker owns and closes them in finally.
      trackUnmanagedFds: false,
      workerData,
    });
    let result: T | undefined;
    let failure: Error | undefined;
    worker.once("message", (value: T) => { result = value; });
    worker.once("error", (error) => { failure = error; });
    // A blocked syscall cannot be cancelled. Let the worker unwind its descriptors once it
    // returns, and hold admission until exit so timed-out walks cannot accumulate.
    const unref = () => worker.unref();
    signal.addEventListener("abort", unref, { once: true });
    worker.once("exit", (code) => {
      signal.removeEventListener("abort", unref);
      if (failure) reject(failure);
      else if (code !== 0 || result === undefined) reject(new Error(`checkout scan worker exited without a result (code ${code})`));
      else resolve(result);
    });
  });
}

function deadlineNs(remainingMs: number): bigint {
  return process.hrtime.bigint() + BigInt(remainingMs) * 1_000_000n;
}

async function scanGitInCheckout(checkout: string, timeoutMs: number) {
  const env = isolatedGitEnvironment();
  for (const key of ["GIT_LITERAL_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) {
    delete env[key];
  }
  const git = await executableLocator.resolveCommand("git", { env });
  if (!git) throw new Error("git ls-files could not start because Git was not found");
  const runtime = resolveOwnedRuntime(currentOwnedRuntime());
  const launcher = {
    command: runtime.command, env: { ...git.env, ...runtime.env }, gitPath: git.path,
    source: ENTER_AND_SCAN, maxBytes: GIT_SCAN_MAX_BYTES,
  };
  // The launcher and Git share the same process and kernel cwd across exec, with no
  // absolute checkout pathname passed to Git that a rename could resolve a second time.
  const result = await run(runtime.command, ["--input-type=commonjs", "-e", ENTER_AND_SCAN,
    resolvePath(checkout), git.path], {
    env: launcher.env, timeoutMs,
    maxBuffer: GIT_SCAN_MAX_BYTES + 128, stdoutEncoding: "latin1",
  });
  if (result.code !== 0 || result.outcomeUnknown || result.overflowed || result.stderr.trim()) {
    throw new Error(describeCommandFailure("git ls-files", result));
  }
  const header = /^(-?\d+):(-?\d+)\n/.exec(result.stdout);
  if (!header) throw new Error("git ls-files did not report its checkout identity");
  const paths = result.stdout.slice(header[0].length);
  if (paths.length > GIT_SCAN_MAX_BYTES) throw new Error("git ls-files exceeded its output limit");
  return { expected: { dev: BigInt(header[1]!), ino: BigInt(header[2]!) }, paths, launcher };
}

function scanFilesystemFailure(path: string, error: unknown) {
  if (error instanceof NestedWalkCapacityError) {
    return { ok: false, category: "capacity",
      reason: `Pool contamination inspection deferred in ${path}: ${error.message}` } as const;
  }
  return { ok: false, category: "observation",
    reason: `Pool contamination inspection could not complete in ${path}: ${String(error)}` } as const;
}

/**
 * Git cleanliness excludes ignored source; filesystem-based Go checks do not. Inspect a
 * reused slot before reset or dependency setup can change its files or ignore rules. This
 * is deliberately conservative, including ignored generated/vendor Go source: neither its
 * name nor its ignore rule proves it belongs to the next check. The one exception is a Go
 * file a known installed Node package ships, which a fresh install reproduces exactly.
 */
export async function inspectPooledCheckInputs(
  path: string,
  shipped: readonly ShippedNodePackageGo[] = SHIPPED_NODE_PACKAGE_GO,
  nestedWalkOptions: NestedWalkOptions = {},
): Promise<
  { ok: true }
  | { ok: false; category: "capacity"; reason: string }
  | { ok: false; category: "observation"; reason: string }
  | { ok: false; category: "state"; reason: string; fingerprint: string; summary: string }
> {
  const timeoutMs = nestedWalkOptions.timeoutMs ?? NESTED_WALK_TIMEOUT_MS;
  const poolKey = nestedWalkOptions.poolId === undefined
    ? `checkout:${resolvePath(path)}`
    : `pool:${nestedWalkOptions.poolId}`;
  let gitScan: Awaited<ReturnType<typeof scanGitInCheckout>>;
  try {
    gitScan = await withScanFilesystemBudget(GIT_SCAN_TIMEOUT_MS, "git ls-files", (checkDeadline) =>
      scanGitInCheckout(path, checkDeadline()), checkoutScanGate);
  } catch (error) {
    return scanFilesystemFailure(path, error);
  }
  const { expected, paths: gitPaths, launcher } = gitScan;
  const found: Buffer[] = [];
  const directories: Buffer[] = [];
  let directoryProofs: DirectoryProof[] = [];
  let indexProofs: IndexProof[] = [];
  for (const entry of gitPaths.split("\0")) {
    if (entry.endsWith("/")) directories.push(Buffer.from(entry.slice(0, -1), "latin1"));
    else if (entry) found.push(Buffer.from(entry, "latin1"));
  }
  if (directories.length > 0) {
    try {
      const nested = await withScanFilesystemBudget(timeoutMs, "nested repository walk", (checkDeadline, signal) =>
        runScanWorker<NestedWalkResult>(nestedWalkOptions.workerUrl, {
          addonPath: nativeStateLockAddonPath(), checkout: path, expected, directories, launcher,
          deadlineNs: deadlineNs(checkDeadline()), maxEntries: nestedWalkOptions.maxEntries ?? NESTED_WALK_MAX_ENTRIES,
          maxHeldDirectories: NESTED_WALK_MAX_HELD_DIRECTORIES,
        }, signal), nestedWalkGate, poolKey);
      directoryProofs = nested.directories;
      indexProofs = nested.indexes;
      for (const file of nested.files) found.push(Buffer.from(file));
      found.sort(Buffer.compare);
    } catch (error) {
      return scanFilesystemFailure(path, error);
    }
  }
  const candidates = found.map((bytes) => {
    const decoded = bytes.toString("utf8");
    return { bytes, text: Buffer.from(decoded).equals(bytes) ? decoded : null };
  });
  const packages = shippedCandidates(candidates.map(({ text }) => text), shipped);
  let explained: Set<string>;
  try {
    let packageProofs: ShippedPackageProof[] = [];
    if (packages.length > 0) {
      packageProofs = await withScanFilesystemBudget(timeoutMs, "shipped Go file verification", (checkDeadline, signal) =>
        runScanWorker<ShippedPackageProof[]>(nestedWalkOptions.shippedWorkerUrl, {
          addonPath: nativeStateLockAddonPath(), checkout: path, expected, packages,
          deadlineNs: deadlineNs(checkDeadline()), maxHeldDirectories: NESTED_WALK_MAX_HELD_DIRECTORIES,
          maxManifestBytes: MAX_MANIFEST_BYTES, maxShippedFileBytes: MAX_SHIPPED_FILE_BYTES,
        }, signal), shippedReadGate, poolKey);
    }
    const proofGate = directoryProofs.length > 0 ? nestedWalkGate : packageProofs.length > 0 ? shippedReadGate : checkoutScanGate;
    const actual = await withScanFilesystemBudget(timeoutMs, "checkout identity verification", (checkDeadline, signal) =>
      runScanWorker<CheckoutIdentity & { explained: string[] }>(nestedWalkOptions.identityWorkerUrl, {
        checkout: path, expected, identityOnly: true, deadlineNs: deadlineNs(checkDeadline()),
        directoryProofs, indexProofs, packageProofs, launcher,
        outerGitPaths: directories.length > 0 ? gitPaths : undefined,
        addonPath: nativeStateLockAddonPath(), maxHeldDirectories: NESTED_WALK_MAX_HELD_DIRECTORIES,
      }, signal), proofGate, proofGate === checkoutScanGate ? undefined : poolKey);
    if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
      throw new Error("checkout anchor changed after Git's scan began");
    }
    explained = new Set(actual.explained);
  } catch (error) {
    return scanFilesystemFailure(path, error);
  }
  const paths = candidates.filter(({ text }) => text === null || !explained.has(text));
  if (paths.length === 0) return { ok: true };
  const allowed = found.length - paths.length;
  // Bound the persisted diagnostic, and quote filenames so line breaks cannot forge entries.
  // Only unexplained files are listed, so the sample always names something to inspect.
  const listed = paths.slice(0, 8).map(({ bytes, text }) => {
    const quoted = text === null
      ? JSON.stringify(bytes.toString("latin1")).replace(/[\u0080-\u00ff]/g, (char) =>
        `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`)
      : JSON.stringify(text);
    return quoted.slice(0, 200);
  }).join(", ");
  const summary = `${paths.length} ignored Go source file(s): ${listed}`
    + (paths.length > 8 ? ", ..." : "");
  return { ok: false, category: "state", summary,
    fingerprint: createHash("sha256").update(JSON.stringify(paths.map(({ bytes }) => bytes.toString("hex")).sort())).digest("hex"),
    reason: `Pool contamination in ${path}: ${summary}`
      + (allowed > 0 ? `. ${allowed} more shipped by installed Node packages were not counted` : "")
      + ". Check command did not run. Inspection left files preserved in place." };
}
