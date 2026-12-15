import { locateExecutable } from "../../executables/locator.ts";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { renameNoReplaceAsync } from "../../symlink-publication.ts";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  enqueueHistoryParents,
  MAX_REPOSITORY_REVISION_PARENTS,
  REPOSITORY_HISTORY_POLICY_V1,
  SUBMISSION_HISTORY_POLICY,
  type RepositoryViewDescriptor,
} from "@shared/repository-access.ts";
import { RepositoryPathSchema } from "@shared/repository-policy.ts";
import {
  allowed as pathAllowed,
  withCheckoutSample,
  metadata,
  assertSameMetadata,
  type CheckoutState,
  validPath,
  workingFile,
  type Layer,
} from "./checkout.ts";
import { openObjectReader } from "./git.ts";
import { autoText, cleanCrlf } from "./line-endings.ts";
import { RepositoryArtifactStorage, snapshotWrite } from "./storage.ts";
import { chargePaths, expansionBudget, expansionExceeded, type PathBudget } from "./path-budget.ts";
import {
  decodedPath,
  descriptor,
  manifestSchema,
  RepositoryCaptureChanged,
  objectBytes,
  oid,
  sha256,
  unavailable,
  type Manifest,
  type ObjectRecord,
} from "./format.ts";

/** sourceBase is the resolved commit used by Workflow diff evidence, including stacked bases. */
export interface RepositoryCaptureInput {
  checkout: string;
  sourceBase: string | null;
}

function metadataBoundary(state: CheckoutState) {
  return JSON.stringify(metadata(state));
}
function checkoutBoundary(state: CheckoutState, working: Layer) {
  return sha256(JSON.stringify([metadataBoundary(state), [...working]]));
}

/** Comparisons honor the index flag even when a working directory replaced
 * the flagged file. Reads and untracked path listings use the literal layer. */
function comparisonLayer(worktree: Layer, normalized: Layer, state: CheckoutState): Layer {
  const comparison = new Map([...worktree, ...normalized]);
  if (!state.assumeUnchanged.size) return comparison;
  function* ancestors(key: string) {
    const raw = Buffer.from(key, "hex");
    for (let i = raw.indexOf(47); i >= 0; i = raw.indexOf(47, i + 1)) yield key.slice(0, 2 * i);
  }
  for (const key of worktree.keys()) {
    for (const parent of ancestors(key)) {
      if (state.assumeUnchanged.has(parent) && state.index.has(parent)) { comparison.delete(key); break; }
    }
  }
  for (const key of state.assumeUnchanged) {
    const staged = state.index.get(key);
    if (staged) {
      for (const parent of ancestors(key)) comparison.delete(parent);
      comparison.set(key, staged);
    } else comparison.delete(key); // An intent-to-add entry has no staged blob.
  }
  return comparison;
}

async function scanWorking(
  executable: string,
  state: CheckoutState,
  signal: AbortSignal,
  readLimit: number,
  accept?: (id: string, bytes: Buffer, key: string, mode: string, chargeRead: (size: number) => void) => void | Promise<void>,
) {
  const layer: Layer = new Map();
  const embedded = new Set(state.embedded);
  let remaining = readLimit;
  const chargeRead = (size: number) => {
    if (size > remaining)
      throw Object.assign(new Error("Worktree scan exceeds read limit"), { code: "worktree_read_limit" });
    remaining -= size;
  };
  for (const key of state.paths) {
    const file = await workingFile(executable, state, key, embedded.has(key), signal, chargeRead);
    if (!file) continue;
    if (file.entry) layer.set(key, file.entry);
    else if (file.data && file.mode) {
      const id = createHash(state.format)
        .update(`blob ${file.data.length}\0`)
        .update(file.data)
        .digest("hex");
      layer.set(key, { id, mode: file.mode });
      if (accept) await accept(id, file.data, key, file.mode, chargeRead);
    }
  }
  return layer;
}

const MAX_WORKTREE_READ_BYTES = 512 * 1024 ** 2;
type SealOptions = Partial<PathBudget> & { storage?: RepositoryArtifactStorage; worktreeReadLimit?: number };
export async function sampleCheckoutBoundary(checkout: string, signal: AbortSignal,
  { storage = new RepositoryArtifactStorage(), worktreeReadLimit = MAX_WORKTREE_READ_BYTES, requireStandaloneCommit, ...limits }:
    SealOptions & { requireStandaloneCommit?: boolean } = {}) {
  const git = await locateExecutable("git");
  if (!git) return unavailable();
  return withCheckoutSample(git.path, checkout, signal, limits, async state => {
    // Continuation proof needs the literal bytes of one complete checkout. A gitlink
    // identifies a nested commit but cannot attest to uncommitted work inside it.
    if (requireStandaloneCommit && (!state.head || state.embedded.length || state.skipWorktree.size ||
        [...state.index.values()].some(entry => entry.mode === "160000"))) return unavailable();
    const charge = storage.requiredBlobBudget();
    const work = await scanWorking(git.path, state, signal, worktreeReadLimit, (id, bytes, key) => {
      if (pathAllowed(key)) charge(id, bytes.length);
    });
    await checkMetadata(git.path, checkout, signal, limits, state);
    return checkoutBoundary(state, work);
  });
}

async function checkMetadata(executable: string, checkout: string, signal: AbortSignal,
  limits: Partial<PathBudget> | undefined, state: CheckoutState) {
  await withCheckoutSample(executable, checkout, signal, limits, async after => {
    assertSameMetadata(state, after);
  });
}

export async function seal(input: RepositoryCaptureInput, pending: string, signal: AbortSignal,
  options: SealOptions = {}) {
  const git = await locateExecutable("git");
  if (!git) return unavailable();
  return withCheckoutSample(git.path, input.checkout, signal, options, (state, commonFd) =>
    sealSample(input, pending, signal, options, git.path, state, commonFd));
}

async function sealSample(input: RepositoryCaptureInput, pending: string, signal: AbortSignal,
  { storage = new RepositoryArtifactStorage(), worktreeReadLimit = MAX_WORKTREE_READ_BYTES, ...limits }: SealOptions, executable: string, state: CheckoutState, commonFd: number) {
  const { index, head, format, common } = state;
  // Workflow displays an abbreviated id. Expand that exact selection while the checkout
  // is still sampled, refusing ambiguous prefixes and never resolving a moving branch.
  const selected = input.sourceBase ?? head;
  if (selected !== null) {
    const width = format === "sha1" ? 40 : 64;
    if (!/^[0-9a-f]{4,64}$/.test(selected) || selected.length > width) unavailable();
  }
  const pathPolicy = new Map<string, boolean>();
  const allowed = (key: string) => {
    if (!pathPolicy.has(key)) pathPolicy.set(key, pathAllowed(key));
    return pathPolicy.get(key)!;
  };
  const output = join(pending, "artifact");
  await snapshotWrite(() => mkdir(output));
  const reader = await openObjectReader(
    executable,
    join(pending, "wrapper"),
    commonFd,
    format === "sha256",
    signal,
    selected,
  );
  const table = new Map<string, ObjectRecord>();
  const binary = new Set<string>();
  const denied = new Set<string>();
  const needed = new Set<string>();
  const sizes = new Map<string, number>();
  const capturedPaths = new Set<string>();

  const hash = (data: Buffer) => createHash(format).update(data).digest("hex");
  async function save(type: ObjectRecord["type"], body: Buffer, expected?: string) {
    const bytes = objectBytes(type, body);
    const id = hash(bytes);
    if (expected && expected !== id) unavailable();
    if (!table.has(id)) {
      await snapshotWrite(() => storage.write(pending, join(output, id), bytes, "required", signal), signal);
      table.set(id, { id, type, mode: 0o400, size: body.length, sha256: sha256(bytes) });
      if (type === "blob" && (body.includes(0) || !isUtf8(body))) binary.add(id);
    }
    return id;
  }

  async function commit(id: string) {
    const { data } = await reader.get(id, "commit");
    if (createHash(format).update(`commit ${data.length}\0`).update(data).digest("hex") !== id) unavailable();
    // Decode just the object IDs. A substring of a decoded commit can retain its
    // entire message or signature for the lifetime of the history descriptor.
    const firstNewline = data.indexOf(10);
    const treeEnd = firstNewline < 0 ? data.length : firstNewline;
    if (treeEnd !== 5 + id.length || data.toString("latin1", 0, 5) !== "tree ") unavailable();
    const tree = oid.parse(data.toString("latin1", 5, treeEnd));
    let parents: string[] | null = [];
    for (let start = treeEnd + 1; start < data.length && data[start] !== 10;) {
      const newline = data.indexOf(10, start);
      const end = newline < 0 ? data.length : newline;
      if (data.toString("latin1", start, start + 7) === "parent ") {
        if (end - start !== 7 + id.length) unavailable();
        if (parents.length === MAX_REPOSITORY_REVISION_PARENTS) {
          parents = null;
          break;
        }
        parents.push(oid.parse(data.toString("latin1", start + 7, end)));
      }
      start = end + 1;
    }
    return { data, id, tree, parents };
  }

  async function scanTree(id: string, prefix: Buffer, layer: Layer, budget: PathBudget) {
    const { data } = await reader.get(id, "tree");
    if (createHash(format).update(`tree ${data.length}\0`).update(data).digest("hex") !== id) unavailable();
    const directories: { id: string; prefix: Buffer }[] = [];
    for (let pos = 0; pos < data.length;) {
      const space = data.indexOf(32, pos), nul = data.indexOf(0, space + 1);
      const end = nul + 1 + id.length / 2;
      if (space < pos || nul <= space + 1 || end > data.length) unavailable();
      const name = data.subarray(space + 1, nul);
      if (name.includes(47)) unavailable();
      const pathBytes = prefix.length + name.length;
      if (!chargePaths(budget, pathBytes)) return null;
      const path = Buffer.concat([prefix, name]);
      const key = validPath(path);
      const child = data.toString("hex", nul + 1, end);
      const mode = data.toString("ascii", pos, space);
      if (mode === "40000") directories.push({ id: child, prefix: Buffer.concat([path, Buffer.from("/")]) });
      else {
        if (!/^(100644|100755|120000|160000)$/.test(mode) || layer.has(key)) unavailable();
        layer.set(key, { mode, id: child });
      }
      pos = end;
    }
    return directories;
  }

  // A tree mounted at a different path can have a different sensitive-path policy.
  const checkedTreeCosts = new Map<string, PathBudget>();
  const treeLocation = (id: string, prefix: Buffer) => id + ":" + prefix.toString("hex");

  function recordTreeCost(location: string, before: PathBudget, after: PathBudget) {
    // The parent charged the directory entry. Include all descendants, even cached ones.
    checkedTreeCosts.set(location, { entries: before.entries - after.entries, pathBytes: before.pathBytes - after.pathBytes });
  }

  async function flatten(tree: string) {
    const budget = expansionBudget(limits);
    const layer: Layer = new Map();
    const treeIds = new Set<string>();
    async function visit(id: string, prefix: Buffer) {
      signal.throwIfAborted();
      const before = { ...budget };
      treeIds.add(id);
      const directories = await scanTree(id, prefix, layer, budget) ?? expansionExceeded();
      for (const directory of directories) {
        await visit(directory.id, directory.prefix);
      }
      recordTreeCost(treeLocation(id, prefix), before, budget);
    }
    await visit(tree, Buffer.alloc(0));
    return { layer, treeIds };
  }

  // Inspect only commit and tree metadata within the old writer's bounded history
  // window. Never request a historical blob or add historical paths to the manifest.
  async function checkHistoricalAliases(tip: RepositoryViewDescriptor["retainedRevisions"][number]) {
    const shallow = new Set(state.shallow);
    if (!tip.parents.length || shallow.has(tip.id)) return;
    if (!needed.size || (needed.size === 1 && needed.has(state.emptyBlob))) return;
    const queue = [tip.id];
    const scheduled = new Set(queue);
    const limit = REPOSITORY_HISTORY_POLICY_V1.maxCommits;
    enqueueHistoryParents(queue, scheduled, tip.parents, limit);
    const counted = new Set<string>();
    let remainingBytes = 64 * 1024 ** 2;
    const expansion = expansionBudget(limits);
    const knownPaths = new Set(capturedPaths);

    async function fitsMetadata(id: string, type: "commit" | "tree") {
      if (table.has(id) || counted.has(id)) return true;
      const { size } = await reader.get(id, type, true);
      if (size > remainingBytes) return false;
      remainingBytes -= size;
      counted.add(id);
      return true;
    }

    async function inspectTree(id: string, prefix: Buffer, budget: PathBudget): Promise<boolean> {
      signal.throwIfAborted();
      const location = treeLocation(id, prefix);
      const cached = checkedTreeCosts.get(location);
      if (cached) return chargePaths(budget, cached.pathBytes, cached.entries);
      if (prefix.length && !chargePaths(expansion, prefix.length - 1)) return false;
      if (!await fitsMetadata(id, "tree")) return false;
      const before = { ...budget };
      const entries: Layer = new Map();
      const directories = await scanTree(id, prefix, entries, budget);
      if (!directories) return false;
      for (const [key, entry] of entries) {
        if (!knownPaths.has(key)) {
          if (!chargePaths(expansion, key.length / 2)) return false;
          knownPaths.add(key);
        }
        if (entry.mode !== "160000" && entry.id !== state.emptyBlob && needed.has(entry.id) && !allowed(key))
          unavailable();
      }
      for (const directory of directories) {
        if (!await inspectTree(directory.id, directory.prefix, budget)) return false;
      }
      recordTreeCost(location, before, budget);
      return true;
    }

    const omitted = new Set<string>();
    for (let i = 1; i < queue.length; i++) {
      const id = queue[i]!;
      if (omitted.has(id) || !await fitsMetadata(id, "commit")) break;
      const { tree, parents } = await commit(id);
      if (!parents || !await inspectTree(tree, Buffer.alloc(0), expansionBudget(limits))) break;
      if (shallow.has(id)) for (const parent of parents) omitted.add(parent);
      enqueueHistoryParents(queue, scheduled, parents, limit);
    }
  }

  async function saveTree(layer: Layer) {
    type Node = { children: Map<string, Node>; files: Map<string, { mode: string; id: string }> };
    const node = (): Node => ({ children: new Map(), files: new Map() });
    const top = node();
    for (const [key, entry] of layer) {
      const parts = Buffer.from(key, "hex").toString("latin1").split("/");
      const leaf = parts.pop()!;
      let dir = top;
      for (const part of parts) {
        if (!dir.children.has(part)) dir.children.set(part, node());
        dir = dir.children.get(part)!;
      }
      dir.files.set(leaf, entry);
    }
    async function write(dir: Node): Promise<string> {
      for (const [name, child] of dir.children) {
        if (dir.files.has(name)) unavailable();
        dir.files.set(name, { mode: "40000", id: await write(child) });
      }
      const entries = [...dir.files]
        .map(([name, e]) => ({
          sort: e.mode === "40000" ? name + "/" : name,
          data: Buffer.concat([Buffer.from(`${e.mode} ${name}\0`, "latin1"), Buffer.from(e.id, "hex")]),
        }))
        .sort((a, b) => (a.sort < b.sort ? -1 : 1));
      return save("tree", Buffer.concat(entries.map((e) => e.data)));
    }
    return write(top);
  }

  function collect(layer: Layer) {
    for (const [key, e] of layer) {
      capturedPaths.add(key);
      if (e.mode !== "160000") (allowed(key) ? needed : denied).add(e.id);
    }
  }

  try {
    const base = reader.base;
    const retainedRevisions: RepositoryViewDescriptor["retainedRevisions"] = [];
    const frontier: RepositoryViewDescriptor["frontier"] = [];
    let headLayer: Layer = new Map();
    for (const anchor of new Set([head, base])) {
      if (!anchor) continue;
      const revision = await commit(anchor);
      const { layer, treeIds } = await flatten(revision.tree);
      if (anchor === head) {
        if (!revision.parents)
          throw Object.assign(new Error("HEAD exceeds the descriptor parent list limit"), { code: "head_parent_limit" });
        retainedRevisions.push({ id: anchor, tree: revision.tree, parents: revision.parents });
        if (revision.parents.length) frontier.push({ revision: anchor, omittedParents: revision.parents });
        headLayer = layer;
      }
      collect(layer);
      await save("commit", revision.data, anchor);
      for (const tree of treeIds) {
        if (!table.has(tree)) await save("tree", (await reader.get(tree, "tree")).data, tree);
      }
    }
    const normalized: Layer = new Map();
    const changedStatSize = new Set<string>();
    const indexHasCrlf = new Map<string, boolean>();
    const chargeBlob = storage.requiredBlobBudget(pending);
    const worktree = await scanWorking(executable, state, signal, worktreeReadLimit, async (id, bytes, key, mode, chargeRead) => {
      sizes.set(id, bytes.length);
      if (allowed(key)) chargeBlob(id, bytes.length);
      const cachedSize = state.indexStatSizes[key];
      if (cachedSize && cachedSize !== bytes.length && (mode === "100644" || mode === "100755")) changedStatSize.add(key);
      const conversion = state.lineEndings.overrides[key] ?? state.lineEndings.fallback;
      if (state.assumeUnchanged.has(key) || mode === "120000" || conversion === "raw" || !bytes.includes("\r\n")) return;
      if (conversion === "auto") {
        if (!autoText(bytes)) return;
        const staged = index.get(key);
        if (staged && staged.mode !== "160000") {
          if (!indexHasCrlf.has(staged.id)) {
            const data = staged.id === id ? bytes : (await reader.get(staged.id, "blob", false, size => {
              chargeRead(size);
              if (allowed(key)) chargeBlob(staged.id, size);
              sizes.set(staged.id, size);
            })).data;
            indexHasCrlf.set(staged.id, data.includes("\r\n") && autoText(data));
          }
          if (indexHasCrlf.get(staged.id)) return;
        }
      }
      const clean = cleanCrlf(bytes);
      const cleanId = createHash(format).update(`blob ${clean.length}\0`).update(clean).digest("hex");
      normalized.set(key, { mode, id: cleanId });
      sizes.set(cleanId, clean.length);
      if (allowed(key)) chargeBlob(cleanId, clean.length);
    });
    collect(index);
    collect(worktree);
    collect(normalized);
    for (const key of Object.keys(state.intentModes)) capturedPaths.add(key);
    const indexTree = await saveTree(index),
      worktreeTree = await saveTree(worktree);
    const worktreeDiffTree = normalized.size || state.assumeUnchanged.size
      ? await saveTree(comparisonLayer(worktree, normalized, state)) : undefined;
    for (const blob of needed) {
      const size = sizes.get(blob) ?? (await reader.get(blob, "blob", true)).size;
      chargeBlob(blob, size);
    }
    // A shared nonempty blob would disclose denied bytes through the allowed path.
    // The canonical empty blob has no payload. Path policy still denies the sensitive name.
    for (const id of denied) if (id !== state.emptyBlob && needed.has(id)) unavailable();
    if (retainedRevisions[0]) await checkHistoricalAliases(retainedRevisions[0]);
    const finalWork = await scanWorking(executable, state, signal, worktreeReadLimit, async (id, bytes, key) => {
      if (worktree.get(key)?.id !== id) throw new RepositoryCaptureChanged("worktree file contents");
      if (needed.has(id) && !table.has(id)) await save("blob", bytes, id);
      const clean = normalized.get(key);
      if (clean && needed.has(clean.id) && !table.has(clean.id)) await save("blob", cleanCrlf(bytes), clean.id);
    });
    if (JSON.stringify([...finalWork]) !== JSON.stringify([...worktree]))
      throw new RepositoryCaptureChanged("worktree entries, modes or gitlinks");
    for (const id of needed) if (!table.has(id)) await save("blob", (await reader.get(id, "blob")).data, id);
    await checkMetadata(executable, input.checkout, signal, limits, state);

    type Classifications = RepositoryViewDescriptor["worktree"][number]["classifications"];
    const keys = [...capturedPaths].sort();
    const indexView: RepositoryViewDescriptor["index"] = [],
      workView: typeof indexView = [];
    const paths = keys.map((key) => {
      const committed = headLayer.get(key),
        staged = index.get(key),
        working = worktree.get(key);
      const classes: Classifications = [];
      const intent = Boolean(state.intentModes[key]);
      const assumeUnchanged = state.assumeUnchanged.has(key);
      const missingIntent = intent && !working && !assumeUnchanged;
      const equal = (a: typeof working, b: typeof working) => a?.id === b?.id && a?.mode === b?.mode;
      if (committed || (!staged && !working && !intent)) classes.push("committed");
      if (!equal(staged, committed)) classes.push("staged");
      if ((!assumeUnchanged && staged && (changedStatSize.has(key) || !equal(staged, normalized.get(key) ?? working))) || missingIntent) classes.push("unstaged");
      if (working && !staged && !assumeUnchanged) classes.push(intent ? "unstaged" : "untracked");
      if ((committed && !staged) || (!assumeUnchanged && staged && !working) || missingIntent) classes.push("deleted");
      if (!allowed(key)) classes.push("sensitive_denied");
      const path = decodedPath(key);
      if (path && RepositoryPathSchema.safeParse(path).success) {
        for (const [e, view] of [
          [staged, indexView],
          [working, workView],
        ] as const) {
          if (!e) continue;
          view.push({
            path,
            classifications: classes,
            binary: binary.has(e.id),
            blob: e.id,
            kind: e.mode === "160000" ? "submodule" : e.mode === "120000" ? "symlink" : "file",
          });
        }
      }
      return { bytes: key, allowed: allowed(key), classifications: classes };
    });
    // Preserve v1 tombstones where they fit. The lease derives the remaining status
    // records from the path manifest without adding a leaf above or below a live entry.
    const live = new Set(workView.map((e) => e.path));
    const dirs = new Set<string>();
    for (const path of live) {
      const parts = path.split("/");
      for (let n = 1; n < parts.length; n++) dirs.add(parts.slice(0, n).join("/"));
    }
    const worktreeLimit = expansionBudget(limits).entries;
    for (const p of paths) {
      if (workView.length >= worktreeLimit) break;
      if (!p.classifications.includes("deleted") || (state.intentModes[p.bytes] && !worktree.has(p.bytes))) continue;
      const path = decodedPath(p.bytes);
      if (
        !path ||
        !RepositoryPathSchema.safeParse(path).success ||
        live.has(path) ||
        dirs.has(path) ||
        path.split("/").some((_, i, parts) => live.has(parts.slice(0, i).join("/")))
      )
        continue;
      workView.push({ path, classifications: p.classifications, kind: "file", binary: false, blob: null });
      live.add(path);
    }
    const manifest: Manifest = {
      version: 1,
      repository: sha256(common),
      view: {
        version: 1,
        policyVersion: 1,
        base,
        head,
        indexTree,
        worktreeTree,
        ...(worktreeDiffTree && { worktreeDiffTree }),
        historyPolicy: SUBMISSION_HISTORY_POLICY,
        retainedRevisions,
        retainedCommitCount: retainedRevisions.length,
        retainedBlobBytes: 0,
        frontier,
        worktree: workView,
        index: indexView,
      },
      paths,
      objects: [...table.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
    };
    const json = JSON.stringify(manifestSchema.parse(manifest));
    const digest = sha256(json);
    descriptor(manifest, digest, "candidate");
    // Recovery treats the final manifest as a sealed candidate. A short write
    // must remain ordinary staging payload that its owner can discard.
    const stagedManifest = join(output, "manifest.tmp");
    await snapshotWrite(async () => {
      await storage.write(pending, stagedManifest, json, "additional", signal);
      await renameNoReplaceAsync(stagedManifest, join(output, "manifest.json"));
    }, signal);
    return { digest, boundary: checkoutBoundary(state, worktree) };
  } finally {
    reader.close();
  }
}
