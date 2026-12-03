import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

const { addonPath, checkout, expected, directories, maxEntries, maxHeldDirectories, deadlineNs } = workerData;
const MAX_INDEX_BYTES = 16n * 1024n * 1024n;
const MAX_GIT_POINTER_BYTES = 64n * 1024n;
const operation = workerData.identityOnly ? "checkout identity verification"
  : workerData.packages ? "shipped Go file verification" : "nested repository walk";
checkDeadline();
if (workerData.identityOnly) {
  const hasProofs = workerData.directoryProofs.length > 0 || workerData.packageProofs.length > 0;
  const explained = hasProofs ? inspectCheckout() : [];
  const stat = lstatSync(checkout, { bigint: true });
  checkDeadline();
  if (!stat.isDirectory()) throw new Error("checkout anchor is not a directory");
  parentPort.postMessage({ dev: stat.dev, ino: stat.ino, explained });
} else {
  parentPort.postMessage(inspectCheckout());
}

function inspectCheckout() {
  const native = createRequire(import.meta.url)(addonPath);
  const metadata = Buffer.from(".git");
  const goSuffix = Buffer.from(".go");
  const separator = Buffer.from("/");
  let remainingEntries = maxEntries;
  let heldDirectories = 0;
  const files = [];
  const directoryProofs = [];
  const indexProofs = [];
  const packageProofs = [];

  function rawComponents(path) {
    return path.toString("latin1").split("/").filter(Boolean).map((entry) => Buffer.from(entry, "latin1"));
  }

  function withDirectory(parent, components, visit) {
    let fd = parent;
    try {
      for (const component of components) {
        checkDeadline();
        if (heldDirectories >= maxHeldDirectories) {
          throw new Error("nested repository walk exceeded its directory descriptor limit");
        }
        const previous = fd;
        fd = native.openPlanDirectory(previous, component);
        heldDirectories++;
        // The caller owns parent. A transit descriptor is only needed to open its child.
        if (previous !== parent) {
          closeSync(previous);
          heldDirectories--;
        }
      }
      checkDeadline();
      return visit(fd);
    } finally {
      if (fd !== parent) {
        closeSync(fd);
        heldDirectories--;
      }
    }
  }

  function withMetadataDirectory(components, visit) {
    const resolved = [];
    for (const component of components) {
      checkDeadline();
      const name = component.toString("latin1");
      if (name === ".") continue;
      if (name === "..") {
        // Validate the route being left as well. Normalizing it first would hide a symlink.
        withDirectory(root, resolved, () => {});
        resolved.pop();
      } else {
        resolved.push(component);
      }
    }
    return withDirectory(root, resolved, visit);
  }

  function runCheckoutGit(fd, directory, mode, description) {
    const { command, source, env, gitPath, maxBytes } = workerData.launcher;
    const result = spawnSync(command, ["--input-type=commonjs", "-e", source, addonPath, gitPath, mode], {
      env, stdio: ["ignore", "pipe", "pipe", fd], encoding: "latin1",
      timeout: checkDeadline(), killSignal: "SIGKILL", maxBuffer: maxBytes + 128,
    });
    checkDeadline();
    const diagnostic = result.stderr?.trim();
    if (result.error || result.status !== 0 || diagnostic) {
      throw new Error(`${description} could not complete: ${result.error?.message || diagnostic || result.signal || result.status}`);
    }
    const expectedHeader = `${directory.dev}:${directory.ino}\n`;
    if (!result.stdout.startsWith(expectedHeader)) throw new Error(`${description} entered a different directory`);
    const output = result.stdout.slice(expectedHeader.length);
    if (output.length > maxBytes) throw new Error(`${description} exceeded its output limit`);
    return output;
  }

  function nestedGitPath(fd, directory, mode) {
    const output = runCheckoutGit(fd, directory, mode, "nested repository git rev-parse");
    if (mode === "shared-index-path" && output === "") return null;
    const path = output.slice(0, -1);
    if (!output.endsWith("\n") || !isAbsolute(path) || path.includes("\0")) {
      throw new Error("nested repository Git metadata path could not be verified");
    }
    return path;
  }

  function confirmOuterInventory(fd) {
    if (workerData.outerGitPaths !== undefined &&
        runCheckoutGit(fd, expected, "ignored", "outer git ls-files confirmation") !== workerData.outerGitPaths) {
      throw new Error("outer ignored Go inventory changed after Git discovery");
    }
  }

  function boundedDigest(fd, before, maxBytes, label) {
    if (!before.isFile() || before.size > maxBytes) {
      throw new Error(`nested repository ${label} is not a bounded regular file`);
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0n;
    for (;;) {
      checkDeadline();
      const length = readSync(fd, buffer, 0, buffer.length);
      if (length === 0) break;
      total += BigInt(length);
      if (total > before.size) throw new Error(`nested repository ${label} changed while reading`);
      hash.update(buffer.subarray(0, length));
    }
    if (total !== before.size || !sameStamp(before, stamp(fd))) {
      throw new Error(`nested repository ${label} changed while reading`);
    }
    return hash.digest("hex");
  }

  function withIndexFile(path, visit) {
    const components = rawComponents(Buffer.from(path, "latin1"));
    const leaf = components.pop();
    const name = leaf?.toString("utf8");
    if (!name || !Buffer.from(name).equals(leaf)) throw new Error("nested repository index path could not be verified");
    return withMetadataDirectory(components, (parent) => {
      let fd;
      try {
        fd = native.openPlanEntry(parent, name, constants.O_RDONLY | constants.O_NONBLOCK);
      } catch (error) {
        if (error.code === "ENOENT") return visit(null);
        throw error;
      }
      try {
        return visit(fd);
      } finally {
        closeSync(fd);
      }
    });
  }

  function indexFileProof(path) {
    return withIndexFile(path, (fd) => {
      if (fd === null) return { path, identity: null };
      const before = fstatSync(fd, { bigint: true });
      const digest = boundedDigest(fd, before, MAX_INDEX_BYTES, "index");
      return { path, identity: { ...stampFields(before), digest } };
    });
  }

  function withGitMarker(fd, visit) {
    checkDeadline();
    const marker = native.openPlanEntry(fd, ".git", constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      return visit(marker);
    } finally {
      closeSync(marker);
    }
  }

  function gitMarkerProof(fd, relative) {
    return withGitMarker(fd, (marker) => {
      const before = fstatSync(marker, { bigint: true });
      if (before.isDirectory()) return { marker: { kind: "directory", dev: before.dev, ino: before.ino }, target: null };
      const bytes = readRegularFile(marker, before, MAX_GIT_POINTER_BYTES);
      const prefix = Buffer.from("gitdir: ");
      if (bytes === null || !bytes.subarray(0, prefix.length).equals(prefix)) {
        throw new Error("nested repository Git pointer is not a bounded regular Git pointer file");
      }
      let end = bytes.length;
      while (bytes[end - 1] === 10 || bytes[end - 1] === 13) end--;
      const name = bytes.subarray(prefix.length, end);
      if (name.length === 0 || name.includes(0)) throw new Error("nested repository Git pointer is invalid");
      // Verify the literal route before Git canonicalizes it.
      const target = name[0] === 47 ? name : Buffer.concat([Buffer.from(anchor), separator, relative, separator, name]);
      return { marker: { kind: "pointer", ...stampFields(before),
        digest: createHash("sha256").update(bytes).digest("hex") }, target };
    });
  }

  function gitDirectoryIdentity(path) {
    try {
      return withMetadataDirectory(rawComponents(path), (fd) => {
        const { dev, ino } = fstatSync(fd, { bigint: true });
        return { dev, ino };
      });
    } catch (error) {
      checkDeadline();
      throw new Error(`nested repository Git metadata path could not be verified: ${error.message}`);
    }
  }

  function selectionIdentity(selection) {
    return selection.target === null ? selection.marker : gitDirectoryIdentity(selection.target);
  }

  function gitDirectoryProof(path, selected) {
    const info = gitDirectoryIdentity(Buffer.from(path, "latin1"));
    if (!sameIdentity(selected, info)) {
      throw new Error("nested repository Git metadata changed after verification");
    }
    return { path, ...info };
  }

  function matchesMetadata(before, after) {
    const a = before.marker;
    const b = after.marker;
    return a.kind === b.kind && a.dev === b.dev && a.ino === b.ino &&
      (a.kind === "directory" || (sameStamp(a, b) && a.digest === b.digest)) &&
      before.directory.path === after.directory.path && before.directory.dev === after.directory.dev &&
      before.directory.ino === after.directory.ino;
  }

  function confirmMetadata(fd, relative, proof) {
    const selection = gitMarkerProof(fd, relative);
    const directory = gitDirectoryProof(proof.directory.path, selectionIdentity(selection));
    if (!matchesMetadata(proof, { marker: selection.marker, directory })) {
      throw new Error("nested repository Git metadata changed after verification");
    }
    return selection;
  }

  function confirmMetadataStamp(fd, selection, directory) {
    const before = selection.marker;
    const current = withGitMarker(fd, (marker) => fstatSync(marker, { bigint: true }));
    const matches = before.kind === "directory" ? current.isDirectory() && sameIdentity(before, current)
      : current.isFile() && sameStamp(before, current);
    if (!matches || !sameIdentity(directory, gitDirectoryProof(directory.path, selectionIdentity(selection)))) {
      throw new Error("nested repository Git metadata changed after verification");
    }
  }

  function matchesIndexFile(before, after) {
    return before.path === after.path && before.identity?.dev === after.identity?.dev &&
      before.identity?.ino === after.identity?.ino && before.identity?.digest === after.identity?.digest;
  }

  function confirmIndexFiles(proofs) {
    return proofs.map((proof) => {
      const current = indexFileProof(proof.path);
      if (!matchesIndexFile(proof, current)) {
        throw new Error("nested repository index changed after verification");
      }
      return current;
    });
  }

  function confirmIndexStamps(proofs) {
    for (const { path, identity } of proofs) {
      const current = withIndexFile(path, (fd) => fd === null ? null : stamp(fd));
      const matches = identity === null ? current === null : current !== null && sameStamp(identity, current);
      if (!matches) throw new Error("nested repository index changed after verification");
    }
  }

  function trackedGoPaths(fd, directory, relative) {
    const selection = gitMarkerProof(fd, relative);
    const selected = selectionIdentity(selection);
    const gitDirectory = gitDirectoryProof(nestedGitPath(fd, directory, "git-dir"), selected);
    const metadata = { marker: selection.marker, directory: gitDirectory };
    const primary = indexFileProof(nestedGitPath(fd, directory, "index-path"));
    const shared = nestedGitPath(fd, directory, "shared-index-path");
    const indexFiles = shared === null ? [primary] : [primary, indexFileProof(shared)];
    const paths = runCheckoutGit(fd, directory, "cached", "nested repository git ls-files");
    // Git may refresh the shared index's timestamps when reading it. The identities
    // and byte digests above capture its contents without treating that as a change.
    confirmIndexFiles(indexFiles);
    confirmMetadata(fd, relative, metadata);
    return { paths: new Set(paths.split("\0")), indexFiles, metadata };
  }

  function metadataEntry(fd, entries) {
    const exact = entries.find((entry) => entry.name.equals(metadata));
    if (exact) return exact;
    const aliases = entries.filter((entry) => !entry.ignored && entry.name.toString("latin1").toLowerCase() === ".git");
    if (aliases.length === 0) return undefined;

    function identity(name) {
      checkDeadline();
      const entryFd = native.openPlanEntry(fd, name, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        return fstatSync(entryFd, { bigint: true });
      } finally {
        closeSync(entryFd);
      }
    }

    let resolved;
    try {
      resolved = identity(".git");
    } catch (error) {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }
    const match = aliases.find((entry) => sameIdentity(resolved, identity(entry.name.toString("latin1"))));
    if (!match) throw new Error("nested repository Git metadata entry changed during traversal");
    return match;
  }

  function visitDirectory(fd, relative, path, parentRepo) {
    const before = stamp(fd);
    const children = [];
    const entries = native.readPlanDirectoryEntriesStrict(fd, remainingEntries + 1, checkDeadline());
    checkDeadline();
    if (entries.length > remainingEntries) throw new Error("nested repository walk exceeded its entry limit");
    remainingEntries -= entries.length;
    const marker = metadataEntry(fd, entries);
    const repo = marker && !marker.ignored
      ? { prefixLength: relative.length + 1, candidates: [] }
      : parentRepo;
    for (const entry of entries) {
      checkDeadline();
      if (entry.ignored || entry === marker) continue;
      const child = Buffer.concat([relative, separator, entry.name]);
      if (entry.directory) {
        children.push(withDirectory(fd, [entry.name], (childFd) => visitDirectory(childFd, child, entry.name, repo)));
      } else if (entry.name.subarray(-goSuffix.length).equals(goSuffix)) {
        if (repo) repo.candidates.push(child);
        else files.push(child);
      }
    }
    const tracked = [];
    if (repo && repo !== parentRepo && repo.candidates.length > 0) {
      const { paths: indexPaths, indexFiles, metadata } = trackedGoPaths(fd, before, relative);
      for (const candidate of repo.candidates) {
        checkDeadline();
        const entry = candidate.subarray(repo.prefixLength).toString("latin1");
        if (indexPaths.has(entry)) tracked.push(entry);
        else files.push(candidate);
      }
      if (tracked.length > 0) indexProofs.push({ path: relative, stamp: before, tracked, indexFiles, metadata });
    }
    if (!sameStamp(before, stamp(fd))) {
      throw new Error("nested repository paths changed during traversal");
    }
    // Children retain only their raw component names. Every proof is charged to the
    // entry budget without duplicating its ancestors' names.
    return { path, stamp: before, children };
  }

  function withFile(parent, path, visit) {
    const components = path.split("/");
    const name = components.pop();
    return withDirectory(parent, components.map((part) => Buffer.from(part)), (directory) => {
      checkDeadline();
      const fd = native.openPlanEntry(directory, name, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        return visit(fd);
      } finally {
        closeSync(fd);
      }
    });
  }

  function readRegularFile(fd, before, limit) {
    if (!before.isFile() || before.size > BigInt(limit)) return null;
    const size = Number(before.size);
    const bytes = Buffer.allocUnsafe(size + 1);
    let total = 0;
    while (total < bytes.length) {
      checkDeadline();
      const read = readSync(fd, bytes, total, bytes.length - total);
      if (read === 0) break;
      total += read;
    }
    if (total !== size || !sameStamp(before, stamp(fd))) return null;
    return bytes.subarray(0, total);
  }

  function regularFile(parent, path, limit) {
    return withFile(parent, path, (fd) => {
      const before = fstatSync(fd, { bigint: true });
      const bytes = readRegularFile(fd, before, limit);
      return bytes === null ? null : { bytes, stamp: stampFields(before) };
    });
  }

  function verifyPackage(checkoutFd, pkg) {
    try {
      withDirectory(checkoutFd, rawComponents(Buffer.from(pkg.root)), (packageFd) => {
        const directory = stamp(packageFd);
        const manifest = regularFile(packageFd, "package.json", workerData.maxManifestBytes);
        if (manifest === null) return;
        const identity = JSON.parse(manifest.bytes.toString("utf8"));
        if (identity?.name !== pkg.name || typeof identity.version !== "string") return;
        const verified = [];
        for (const file of pkg.files) {
          checkDeadline();
          const pin = file.pins.find(({ version }) => version === identity.version);
          if (!pin) continue;
          try {
            const current = regularFile(packageFd, file.inner, workerData.maxShippedFileBytes);
            if (current !== null && createHash("sha256").update(current.bytes).digest("hex") === pin.digest) {
              verified.push({ inner: file.inner, stamp: current.stamp });
            }
          } catch {
            // A candidate whose bytes could not be verified stays unexplained.
          }
        }
        if (verified.length > 0 && sameStamp(directory, stamp(packageFd))) {
          packageProofs.push({ root: pkg.root, stamp: directory, manifest: manifest.stamp, files: verified });
        }
      });
    } catch {
      // A missing or invalid manifest cannot exempt any of the package's files.
    }
    checkDeadline();
  }

  function confirmIndex(checkoutFd, proof) {
    const relative = Buffer.from(proof.path);
    const matches = withDirectory(checkoutFd, rawComponents(relative), (fd) => {
      if (!sameStamp(proof.stamp, stamp(fd))) return false;
      const { paths, indexFiles, metadata } = trackedGoPaths(fd, proof.stamp, relative);
      return matchesMetadata(proof.metadata, metadata) && proof.indexFiles.length === indexFiles.length &&
        proof.indexFiles.every((file, index) => matchesIndexFile(file, indexFiles[index])) &&
        proof.tracked.every((entry) => paths.has(entry));
    });
    if (!matches) throw new Error("nested repository index or paths changed after traversal");
  }

  function verifyDirectory(fd, proof) {
    if (!sameStamp(proof.stamp, stamp(fd))) return false;
    for (const child of proof.children) {
      if (!withDirectory(fd, [Buffer.from(child.path)], (childFd) => verifyDirectory(childFd, child))) return false;
    }
    return sameStamp(proof.stamp, stamp(fd));
  }

  function confirmDirectory(checkoutFd, proof) {
    try {
      if (withDirectory(checkoutFd, rawComponents(Buffer.from(proof.path)), (fd) => verifyDirectory(fd, proof))) return;
    } catch {
      checkDeadline();
    }
    throw new Error("nested repository paths changed after traversal");
  }

  function fileMatches(packageFd, path, expectedStamp) {
    try {
      return sameStamp(expectedStamp, withFile(packageFd, path, stamp));
    } catch {
      checkDeadline();
      return false;
    }
  }

  function confirmPackage(checkoutFd, proof) {
    try {
      const verified = withDirectory(checkoutFd, rawComponents(Buffer.from(proof.root)), (packageFd) => {
        if (!sameStamp(proof.stamp, stamp(packageFd)) ||
            !fileMatches(packageFd, "package.json", proof.manifest)) return [];
        const matched = proof.files.filter((file) => fileMatches(packageFd, file.inner, file.stamp));
        return sameStamp(proof.stamp, stamp(packageFd)) ? matched : [];
      });
      return verified.map((file) => `${proof.root}/${file.inner}`);
    } catch {
      checkDeadline();
      // Without a matching package and file identity, keep the candidate unexplained.
      return [];
    }
  }

  function confirmProofStamps(checkoutFd, indexSnapshots) {
    for (const proof of workerData.directoryProofs) confirmDirectory(checkoutFd, proof);
    for (const { relative, selection, directory, files } of indexSnapshots) {
      withDirectory(checkoutFd, rawComponents(relative), (fd) => confirmMetadataStamp(fd, selection, directory));
      confirmIndexStamps(files);
    }
    return workerData.packageProofs.flatMap((proof) => confirmPackage(checkoutFd, proof));
  }

  // Resolve legitimate symlinks in the configured prefix. The canonical checkout and
  // every descendant open are descriptor-relative and refuse symlinks.
  const absoluteCheckout = resolve(checkout);
  checkDeadline();
  const canonicalParent = realpathSync(dirname(absoluteCheckout));
  checkDeadline();
  const anchor = join(canonicalParent, basename(absoluteCheckout));
  const root = openSync("/", constants.O_RDONLY | constants.O_DIRECTORY);
  heldDirectories = 1;
  try {
    withDirectory(root, rawComponents(Buffer.from(anchor)), (checkoutFd) => {
      const actual = fstatSync(checkoutFd, { bigint: true });
      checkDeadline();
      if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
        throw new Error("checkout anchor changed after Git's scan began");
      }
      if (workerData.identityOnly) {
        for (const proof of workerData.indexProofs) confirmIndex(checkoutFd, proof);
        // A later Git process can change an earlier index or its selector without touching the worktree.
        const indexSnapshots = workerData.indexProofs.map((proof) => {
          const relative = Buffer.from(proof.path);
          const selection = withDirectory(checkoutFd, rawComponents(relative), (fd) =>
            confirmMetadata(fd, relative, proof.metadata));
          return { relative, selection, directory: proof.metadata.directory, files: confirmIndexFiles(proof.indexFiles) };
        });
        // Nested Git and index reads can overlap a write to an ordinary ignored path.
        confirmOuterInventory(checkoutFd);
        let explained = confirmProofStamps(checkoutFd, indexSnapshots);
        if (workerData.outerGitPaths !== undefined) {
          // A stamp check can overlap an outer write, and Git cannot see writes inside
          // its opaque nested entries. Recheck both views without rerunning nested Git.
          confirmOuterInventory(checkoutFd);
          explained = confirmProofStamps(checkoutFd, indexSnapshots);
        }
        for (const file of explained) files.push(file);
      } else if (workerData.packages) {
        for (const pkg of workerData.packages) verifyPackage(checkoutFd, pkg);
      } else {
        for (const bytes of directories) {
          if (--remainingEntries < 0) throw new Error("nested repository walk exceeded its entry limit");
          const relative = Buffer.from(bytes);
          directoryProofs.push(withDirectory(checkoutFd, rawComponents(relative), (fd) => visitDirectory(fd, relative, relative, null)));
        }
      }
    });
  } finally {
    closeSync(root);
  }
  checkDeadline();
  if (workerData.identityOnly) return files;
  if (workerData.packages) return packageProofs;
  return { files, directories: directoryProofs, indexes: indexProofs };
}

function stampFields({ dev, ino, ctimeNs, mtimeNs, size }) {
  return { dev, ino, ctimeNs, mtimeNs, size };
}

function stamp(fd) {
  return stampFields(fstatSync(fd, { bigint: true }));
}

function sameStamp(before, after) {
  return sameIdentity(before, after) &&
    before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs && before.size === after.size;
}

function sameIdentity(before, after) {
  return before.dev === after.dev && before.ino === after.ino;
}

function checkDeadline() {
  const remaining = Number(deadlineNs - process.hrtime.bigint()) / 1_000_000;
  if (remaining <= 0) throw new Error(`${operation} exceeded its time limit`);
  return Math.ceil(remaining);
}
