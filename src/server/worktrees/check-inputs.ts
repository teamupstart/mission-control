import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { createLimiter } from "../llm/structured.ts";
import { describeCommandFailure, run } from "../util/exec.ts";

const NODE_MODULES = "node_modules";
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_SHIPPED_FILE_BYTES = 1024 * 1024;
/**
 * How many shipped-file checks one scan runs at once. Each reads a manifest and a Go file, and
 * a read that fails (`EMFILE` included) counts the file as unexplained, so a slot holding many
 * copies of a pinned package must not open them all together.
 */
export const SHIPPED_FILE_CHECK_CONCURRENCY = 16;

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

/**
 * A regular file's bytes, never through a link, or null when it is not one or exceeds `limit`.
 * Git reported real directories, and the file itself must be real too.
 */
async function regularFileBytes(file: string, limit: number): Promise<Buffer | null> {
  try {
    const stats = await lstat(file);
    if (!stats.isFile() || stats.size > limit) return null;
    const bytes = await readFile(file);
    return bytes.length <= limit ? bytes : null;
  } catch {
    return null;
  }
}

/** The `name` and `version` a package directory's regular, bounded `package.json` declares. */
async function manifestIdentity(packageDirectory: string): Promise<{ name: string; version: string } | null> {
  const bytes = await regularFileBytes(join(packageDirectory, "package.json"), MAX_MANIFEST_BYTES);
  if (!bytes) return null;
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const { name, version } = parsed as { name?: unknown; version?: unknown };
    return typeof name === "string" && typeof version === "string" ? { name, version } : null;
  } catch {
    return null;
  }
}

/**
 * Whether an ignored Go file is shipped content of an installed Node package: the innermost
 * `node_modules/<package>` directory's own `package.json` declares a name and version listed in
 * `shipped`, that version lists the file's path inside the package, and the file's bytes have
 * the listed SHA-256. A fresh checkout with the same dependency installed holds those exact
 * bytes, so the file cannot make a reused slot's check differ from a fresh one. Any other Go
 * file in `node_modules`, including a listed one that was edited, is still unexplained.
 */
async function shippedByInstalledNodePackage(
  checkout: string,
  relativePath: string,
  shipped: readonly ShippedNodePackageGo[],
  manifests: Map<string, Promise<{ name: string; version: string } | null>>,
): Promise<boolean> {
  const location = nodePackageLocation(relativePath);
  if (!location) return false;
  const candidates = shipped.filter((entry) => entry.name === location.name && Object.hasOwn(entry.files, location.inner));
  if (candidates.length === 0) return false;
  let identity = manifests.get(location.root);
  if (!identity) {
    identity = manifestIdentity(join(checkout, location.root));
    manifests.set(location.root, identity);
  }
  const installed = await identity;
  const entry = installed?.name === location.name
    ? candidates.find((candidate) => candidate.version === installed.version)
    : undefined;
  if (!entry) return false;
  const bytes = await regularFileBytes(join(checkout, relativePath), MAX_SHIPPED_FILE_BYTES);
  return bytes !== null && createHash("sha256").update(bytes).digest("hex") === entry.files[location.inner];
}

/**
 * Git cleanliness excludes ignored source; filesystem-based Go checks do not. Inspect a
 * reused slot before reset or dependency setup can change its files or ignore rules. This
 * is deliberately conservative, including ignored generated/vendor Go source: neither its
 * name nor its ignore rule proves it belongs to the next check. The one exception is a Go
 * file a known installed Node package ships, which a fresh install reproduces exactly (see
 * `shippedByInstalledNodePackage`). Nothing is deleted.
 */
export async function inspectPooledCheckInputs(
  path: string,
  shipped: readonly ShippedNodePackageGo[] = SHIPPED_NODE_PACKAGE_GO,
): Promise<
  { ok: true } | { ok: false; category: "state" | "observation"; reason: string }
> {
  const env = isolatedGitEnvironment();
  // This scan owns its wildcard semantics, including matching nested Go paths.
  for (const key of ["GIT_LITERAL_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) {
    delete env[key];
  }
  const result = await run("git", ["-C", path, "ls-files", "--others", "--ignored",
    "--exclude-standard", "-z", "--", "*.go"], {
    env, timeoutMs: 15_000, maxBuffer: 1024 * 1024,
  });
  // Git can skip unreadable directories with only a warning and exit zero. Any stderr
  // makes completeness unproven; never turn partial traversal into a clean inspection.
  if (result.code !== 0 || result.outcomeUnknown || result.overflowed || result.stderr.trim()) {
    return { ok: false, category: "observation",
      reason: `Pool contamination inspection could not complete in ${path}: ${describeCommandFailure("git ls-files", result)}` };
  }
  const found = result.stdout.split("\0").filter(Boolean);
  const manifests = new Map<string, Promise<{ name: string; version: string } | null>>();
  const limit = createLimiter(SHIPPED_FILE_CHECK_CONCURRENCY);
  const explained = await Promise.all(found.map((entry) =>
    limit(() => shippedByInstalledNodePackage(path, entry, shipped, manifests))));
  const paths = found.filter((_, index) => !explained[index]);
  if (paths.length === 0) return { ok: true };
  const allowed = found.length - paths.length;
  // Bound the persisted diagnostic, and quote filenames so line breaks cannot forge entries.
  // Only unexplained files are listed, so the sample always names something to inspect.
  const listed = paths.slice(0, 8).map((entry) => JSON.stringify(entry).slice(0, 200)).join(", ");
  return { ok: false, category: "state",
    reason: `Pool contamination in ${path}: ${paths.length} ignored Go source file(s): ${listed}`
      + (paths.length > 8 ? ", ..." : "")
      + (allowed > 0 ? `. ${allowed} more shipped by installed Node packages were not counted` : "")
      + ". Check command did not run. Slot quarantined; files preserved in place. Inspect and preserve the artifacts before recovering or destroying the slot." };
}
