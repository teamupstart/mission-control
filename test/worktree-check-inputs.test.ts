// A clean Git status must not vouch for ignored source left in a reusable check slot.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import {
  inspectPooledCheckInputs,
  nodePackageLocation,
  SHIPPED_FILE_CHECK_CONCURRENCY,
  SHIPPED_NODE_PACKAGE_GO,
  type ShippedNodePackageGo,
} from "../src/server/worktrees/check-inputs.ts";
import { gitIn, mkOriginAndClone } from "./helpers/git-fixture.ts";

function fixture(t: TestContext) {
  const repo = mkOriginAndClone("mission-check-inputs-");
  t.after(() => rmSync(repo.root, { recursive: true, force: true }));
  writeFileSync(join(repo.clone, ".gitignore"), ".local/\n.pipeline/\ndeps/\nnode_modules/\n*.go\n");
  gitIn(repo.clone, "add", ".gitignore");
  gitIn(repo.clone, "commit", "-qm", "ignore fixtures");
  return repo.clone;
}

test("tracked Go and ignored non-source caches do not contaminate a check", async (t) => {
  const path = fixture(t);
  writeFileSync(join(path, "main.go"), "package main\n");
  gitIn(path, "add", "-f", "main.go");
  gitIn(path, "commit", "-qm", "tracked Go");
  mkdirSync(join(path, "deps"));
  writeFileSync(join(path, "deps/cache"), "warm");
  assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
  assert.equal(readFileSync(join(path, "deps/cache"), "utf8"), "warm");
});

test("ignored source is detected anywhere, including dependencies, with bounded quoted diagnostics", async (t) => {
  const path = fixture(t);
  mkdirSync(join(path, "deps"));
  for (let i = 0; i < 12; i++) writeFileSync(join(path, `deps/${String(i).padStart(2, "0")}.go`), "package old\n");
  // Sort the unusual filename into the sample so escaping is actually observable.
  writeFileSync(join(path, "00-line\nbreak.go"), "package old\n");
  const result = await inspectPooledCheckInputs(path);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "state");
  assert.match(result.reason, /13 ignored Go source/);
  assert.ok(result.reason.includes('"00-line\\nbreak.go"'), "the filename newline must be escaped");
  assert.equal(result.reason.includes("\n"), false, "a filename must not introduce a raw diagnostic line");
  assert.deepEqual(result.reason.match(/"[^"]*"/g), [
    '"00-line\\nbreak.go"',
    '"deps/00.go"', '"deps/01.go"', '"deps/02.go"', '"deps/03.go"',
    '"deps/04.go"', '"deps/05.go"', '"deps/06.go"',
  ], "the diagnostic must list exactly the first eight paths, stopping before deps/07.go");
  assert.doesNotMatch(result.reason, /deps\/(?:07|08|09|10|11)\.go/);
  assert.match(result.reason, /\.\.\./);
  assert.ok(result.reason.length < 2500);
  assert.equal(readFileSync(join(path, "00-line\nbreak.go"), "utf8"), "package old\n");
});

// The exact files a clean slot held when two reviews quarantined it (issue #1837).
const SHIPPED_GO = [
  "node_modules/aws-cdk/lib/init-templates/app/go/%name%.template.go",
  "node_modules/aws-cdk/lib/init-templates/app/go/%name%_test.template.go",
  "node_modules/aws-cdk/lib/init-templates/sample-app/go/%name%.template.go",
  "node_modules/aws-cdk/lib/init-templates/sample-app/go/%name%_test.template.go",
  "node_modules/flatted/golang/pkg/flatted/flatted.go",
];

// Stand-in tarball bytes, pinned the way the built-in list pins the real ones.
const shippedBytes = (inner: string) => `package shipped // ${inner}\n`;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const inside = (file: string) => file.split("node_modules/").at(-1)!.split("/").slice(1).join("/");
const PINNED: ShippedNodePackageGo[] = [
  { name: "aws-cdk", version: "2.1149.0", files: Object.fromEntries(SHIPPED_GO.slice(0, 4)
    .map((file) => [inside(file), sha256(shippedBytes(inside(file)))])) },
  { name: "flatted", version: "3.4.4", files: { [inside(SHIPPED_GO[4]!)]: sha256(shippedBytes(inside(SHIPPED_GO[4]!))) } },
];
const VERSIONS: Record<string, string> = { "aws-cdk": "2.1149.0", flatted: "3.4.4" };

function install(path: string, root: string, files: string[], name = root.split("node_modules/").at(-1)!,
  version = VERSIONS[name] ?? "1.0.0") {
  mkdirSync(join(path, root), { recursive: true });
  writeFileSync(join(path, root, "package.json"), JSON.stringify({ name, version }));
  for (const file of files) {
    mkdirSync(join(path, file, ".."), { recursive: true });
    writeFileSync(join(path, file), shippedBytes(inside(file)));
  }
}

test("Go files installed Node packages ship, with their pinned bytes, do not contaminate a clean slot", async (t) => {
  const path = fixture(t);
  install(path, "node_modules/aws-cdk", SHIPPED_GO.slice(0, 4));
  install(path, "node_modules/flatted", SHIPPED_GO.slice(4));
  // Nested, pnpm-style and workspace layouts resolve to their innermost installed package.
  install(path, "node_modules/outer/node_modules/flatted",
    ["node_modules/outer/node_modules/flatted/golang/pkg/flatted/flatted.go"]);
  install(path, "node_modules/.pnpm/flatted@3.4.4/node_modules/flatted",
    ["node_modules/.pnpm/flatted@3.4.4/node_modules/flatted/golang/pkg/flatted/flatted.go"]);
  install(path, "apps/web/node_modules/flatted", ["apps/web/node_modules/flatted/golang/pkg/flatted/flatted.go"]);
  assert.equal(gitIn(path, "status", "--porcelain"), "");
  assert.deepEqual(await inspectPooledCheckInputs(path, PINNED), { ok: true });
  for (const file of SHIPPED_GO) assert.equal(readFileSync(join(path, file), "utf8"), shippedBytes(inside(file)));
});

test("a listed Go file whose bytes changed still quarantines, named and preserved", async (t) => {
  const path = fixture(t);
  install(path, "node_modules/aws-cdk", SHIPPED_GO.slice(0, 4));
  install(path, "node_modules/flatted", SHIPPED_GO.slice(4));
  // A task overwrote the dependency's own source; node_modules is ignored, so Git stays clean.
  const edited = "package flatted\n// leftover diagnostic edit\n";
  writeFileSync(join(path, SHIPPED_GO[4]!), edited);
  assert.equal(gitIn(path, "status", "--porcelain"), "");
  const result = await inspectPooledCheckInputs(path, PINNED);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "state");
  assert.match(result.reason, /1 ignored Go source file\(s\): "node_modules\/flatted\/golang\/pkg\/flatted\/flatted\.go"/);
  assert.match(result.reason, /4 more shipped by installed Node packages were not counted/);
  assert.match(result.reason, /files preserved in place/);
  assert.equal(readFileSync(join(path, SHIPPED_GO[4]!), "utf8"), edited);
});

test("Go in node_modules that no installed package version is pinned to ship still quarantines, naming only those files", async (t) => {
  const path = fixture(t);
  install(path, "node_modules/flatted", SHIPPED_GO.slice(4));
  // A package that ships no pinned Go, a directory that claims the wrong package, and a
  // listed path under a version whose bytes were never pinned.
  install(path, "node_modules/other", ["node_modules/other/go/x.go"]);
  install(path, "node_modules/aws-cdk", ["node_modules/aws-cdk/lib/init-templates/app/go/%name%.template.go"], "not-aws-cdk");
  install(path, "apps/web/node_modules/flatted", ["apps/web/node_modules/flatted/golang/pkg/flatted/flatted.go"],
    "flatted", "3.4.5");
  const residue = [
    // Unrelated work written beside a package's own shipped Go sources.
    "node_modules/flatted/scratch.go",
    "node_modules/flatted/golang/pkg/flatted/diagnostic.go",
    "node_modules/flatted/golang/pkg/flatted/flatted.go.go",
    "node_modules/scratch.go",
    "node_modules/@scope/loose.go",
    "node_modules/leftover/golang/pkg/flatted/flatted.go",
    "node_modules/flatted/node_modules/stray.go",
  ];
  for (const file of residue) {
    mkdirSync(join(path, file, ".."), { recursive: true });
    writeFileSync(join(path, file), "package old\n");
  }
  // A linked manifest is not an installed package's own, and a linked file is not its bytes.
  mkdirSync(join(path, "node_modules/linked/node_modules/flatted/golang/pkg/flatted"), { recursive: true });
  symlinkSync(join(path, "node_modules/flatted/package.json"),
    join(path, "node_modules/linked/node_modules/flatted/package.json"));
  const linked = "node_modules/linked/node_modules/flatted/golang/pkg/flatted/flatted.go";
  writeFileSync(join(path, linked), shippedBytes(inside(linked)));
  install(path, "node_modules/.pnpm/a/node_modules/flatted", []);
  const linkedFile = "node_modules/.pnpm/a/node_modules/flatted/golang/pkg/flatted/flatted.go";
  mkdirSync(join(path, linkedFile, ".."), { recursive: true });
  symlinkSync(join(path, SHIPPED_GO[4]!), join(path, linkedFile));
  const unexplained = [...residue, linked, linkedFile, "node_modules/other/go/x.go",
    "node_modules/aws-cdk/lib/init-templates/app/go/%name%.template.go",
    "apps/web/node_modules/flatted/golang/pkg/flatted/flatted.go"];
  const result = await inspectPooledCheckInputs(path, PINNED);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "state");
  assert.match(result.reason, new RegExp(`${unexplained.length} ignored Go source file\\(s\\)`));
  const listed: string[] = result.reason.match(/"[^"]*"/g) ?? [];
  assert.equal(listed.includes(JSON.stringify(SHIPPED_GO[4])), false, "a shipped file is not listed as evidence");
  for (const entry of listed) assert.ok(unexplained.includes(JSON.parse(entry)), entry);
  assert.match(result.reason, /1 more shipped by installed Node packages were not counted/);
  for (const file of residue) assert.equal(readFileSync(join(path, file), "utf8"), "package old\n");
});

test("a slot with many more pinned package copies than the read limit checks every one and keeps each result", async (t) => {
  const path = fixture(t);
  const copies = SHIPPED_FILE_CHECK_CONCURRENCY * 3 + 5;
  const edited: string[] = [];
  for (let i = 0; i < copies; i++) {
    const root = `apps/w${String(i).padStart(3, "0")}/node_modules/flatted`;
    const file = `${root}/golang/pkg/flatted/flatted.go`;
    install(path, root, [file]);
    // Spread the edits through the scan, so a lost or reordered result would show.
    if (i % 7 === 3) {
      writeFileSync(join(path, file), "package flatted // edited\n");
      edited.push(file);
    }
  }
  const result = await inspectPooledCheckInputs(path, PINNED);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, new RegExp(`${edited.length} ignored Go source file\\(s\\)`));
  assert.match(result.reason, new RegExp(`${copies - edited.length} more shipped by installed Node packages were not counted`));
  const listed: string[] = (result.reason.match(/"[^"]*"/g) ?? []).map((entry) => JSON.parse(entry));
  assert.deepEqual(listed, edited.slice(0, 8), "exactly the edited copies are listed, in scan order");
});

test("the built-in pins accept the bytes aws-cdk 2.1149.0 and flatted 3.4.4 actually ship", async (t) => {
  // Byte-exact copies from the registry tarballs; see test/fixtures/shipped-node-go/README.md.
  const shippedCopies = join(dirname(fileURLToPath(import.meta.url)), "fixtures/shipped-node-go");
  const path = fixture(t);
  for (const { name, version, files } of SHIPPED_NODE_PACKAGE_GO) {
    mkdirSync(join(path, "node_modules", name), { recursive: true });
    writeFileSync(join(path, "node_modules", name, "package.json"), JSON.stringify({ name, version }));
    for (const inner of Object.keys(files)) {
      const target = join(path, "node_modules", name, inner);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(shippedCopies, `${name}-${version}`, `${inner}.txt`), target);
    }
  }
  assert.deepEqual(
    gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "--", "*.go").split("\n").sort(),
    [...SHIPPED_GO].sort(),
    "the slot holds exactly the five files issue #1837 named",
  );
  assert.equal(gitIn(path, "status", "--porcelain"), "");
  assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
});

test("shipped-file reads never exceed the concurrency limit", async (t) => {
  const path = fixture(t);
  const copies = SHIPPED_FILE_CHECK_CONCURRENCY * 3 + 5;
  for (let i = 0; i < copies; i++) {
    const root = `apps/w${String(i).padStart(3, "0")}/node_modules/flatted`;
    install(path, root, [`${root}/golang/pkg/flatted/flatted.go`]);
  }
  // Count the scan's open reads through the module it imports them from. Each one is held
  // briefly, so an unbounded scan would have every candidate's read open at once.
  const readFile = fsPromises.readFile;
  let active = 0;
  let peak = 0;
  const mocked = t.mock.method(fsPromises, "readFile", async (...args: Parameters<typeof readFile>) => {
    active++;
    peak = Math.max(peak, active);
    try {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return await readFile(...args);
    } finally {
      active--;
    }
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await inspectPooledCheckInputs(path, PINNED), { ok: true });
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(mocked.mock.callCount(), copies * 2, "every manifest and Go file was read");
  assert.ok(peak <= SHIPPED_FILE_CHECK_CONCURRENCY, `at most ${SHIPPED_FILE_CHECK_CONCURRENCY} reads were open at once, saw ${peak}`);
  assert.ok(peak > 1, "reads still overlap below the limit");
});

for (const unreadable of ["package.json", "golang/pkg/flatted/flatted.go"]) {
  test(`a shipped file whose ${unreadable === "package.json" ? "manifest" : "Go source"} cannot be read quarantines, named and preserved`, async (t) => {
    const path = fixture(t);
    install(path, "node_modules/flatted", SHIPPED_GO.slice(4));
    const target = join(path, "node_modules/flatted", unreadable);
    const before = readFileSync(target);
    chmodSync(target, 0);
    let result: Awaited<ReturnType<typeof inspectPooledCheckInputs>>;
    try {
      // Git still lists the file; only reading its bytes fails.
      result = await inspectPooledCheckInputs(path, PINNED);
    } finally {
      chmodSync(target, 0o644);
    }
    assert.equal(result.ok, false, "a read that fails never proves a file is shipped content");
    if (result.ok) return;
    assert.equal(result.category, "state");
    assert.match(result.reason, /1 ignored Go source file\(s\): "node_modules\/flatted\/golang\/pkg\/flatted\/flatted\.go"/);
    assert.match(result.reason, /files preserved in place/);
    assert.ok(readFileSync(target).equals(before), "the unreadable file is left exactly as it was");
  });
}

// Both the shipped Go file and its package's manifest are read only up to 1 MiB.
const ONE_MIB = 1024 * 1024;
const FLATTED_GO = "golang/pkg/flatted/flatted.go";

/** Go bytes of exactly `size`, and a pin of those very bytes, so only the size limit can refuse them. */
function sizedGo(size: number): { bytes: Buffer; pin: ShippedNodePackageGo } {
  const bytes = Buffer.alloc(size, "/");
  bytes.write("package flatted\n");
  return { bytes, pin: { name: "flatted", version: "3.4.4",
    files: { [FLATTED_GO]: createHash("sha256").update(bytes).digest("hex") } } };
}

/** A valid `package.json` for flatted 3.4.4, padded with trailing whitespace to exactly `size` bytes. */
function sizedManifest(size: number): string {
  const json = JSON.stringify({ name: "flatted", version: "3.4.4" });
  return json + " ".repeat(size - json.length);
}

for (const { label, grows } of [
  { label: "a shipped Go file", grows: "go" },
  { label: "a package manifest", grows: "manifest" },
] as const) {
  test(`${label} of exactly 1 MiB is read, and one byte more quarantines with the Go file named and preserved`, async (t) => {
    for (const extra of [0, 1]) {
      const path = fixture(t);
      const go = sizedGo(grows === "go" ? ONE_MIB + extra : 64);
      const manifest = sizedManifest(grows === "manifest" ? ONE_MIB + extra : 64);
      mkdirSync(join(path, "node_modules/flatted/golang/pkg/flatted"), { recursive: true });
      writeFileSync(join(path, "node_modules/flatted/package.json"), manifest);
      writeFileSync(join(path, "node_modules/flatted", FLATTED_GO), go.bytes);
      assert.equal(gitIn(path, "status", "--porcelain"), "");
      const result = await inspectPooledCheckInputs(path, [go.pin]);
      if (extra === 0) {
        assert.deepEqual(result, { ok: true }, `${label} at the limit is inspected and exempt`);
      } else {
        assert.equal(result.ok, false, `${label} one byte over the limit is not exempt`);
        if (result.ok) return;
        assert.equal(result.category, "state");
        assert.match(result.reason, /1 ignored Go source file\(s\): "node_modules\/flatted\/golang\/pkg\/flatted\/flatted\.go"/);
        assert.match(result.reason, /files preserved in place/);
      }
      assert.ok(readFileSync(join(path, "node_modules/flatted", FLATTED_GO)).equals(go.bytes));
      assert.equal(readFileSync(join(path, "node_modules/flatted/package.json"), "utf8"), manifest);
    }
  });
}

test("the built-in pins name exact versions and SHA-256 digests, and reject other bytes", async (t) => {
  const seen = new Set<string>();
  for (const entry of SHIPPED_NODE_PACKAGE_GO) {
    assert.match(entry.version, /^\d+\.\d+\.\d+$/, `${entry.name} pins an exact version`);
    assert.equal(seen.has(`${entry.name}@${entry.version}`), false);
    seen.add(`${entry.name}@${entry.version}`);
    for (const [inner, digest] of Object.entries(entry.files)) {
      assert.match(inner, /\.go$/);
      assert.equal(nodePackageLocation(`node_modules/${entry.name}/${inner}`)?.inner, inner);
      assert.match(digest, /^[a-f0-9]{64}$/);
    }
  }
  assert.deepEqual([...seen].sort(), ["aws-cdk@2.1149.0", "flatted@3.4.4"]);
  // The issue's exact paths and versions, with anything but the tarball bytes, quarantine by default.
  const path = fixture(t);
  install(path, "node_modules/aws-cdk", SHIPPED_GO.slice(0, 4));
  install(path, "node_modules/flatted", SHIPPED_GO.slice(4));
  const result = await inspectPooledCheckInputs(path);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /5 ignored Go source file\(s\)/);
});

test("a package location is the innermost node_modules entry with something below it", () => {
  assert.deepEqual(nodePackageLocation("node_modules/flatted/golang/pkg/flatted/flatted.go"),
    { root: "node_modules/flatted", name: "flatted", inner: "golang/pkg/flatted/flatted.go" });
  assert.deepEqual(nodePackageLocation("node_modules/@scope/pkg/a.go"),
    { root: "node_modules/@scope/pkg", name: "@scope/pkg", inner: "a.go" });
  assert.deepEqual(nodePackageLocation("node_modules/a/node_modules/b/c.go"),
    { root: "node_modules/a/node_modules/b", name: "b", inner: "c.go" });
  assert.equal(nodePackageLocation("apps/web/node_modules/a/b.go")?.root, "apps/web/node_modules/a");
  for (const loose of ["main.go", "node_modules/x.go", "node_modules/@scope/x.go",
    "node_modules/a/node_modules/x.go", "vendor/node_modules.go", "Node_Modules/a/b.go"]) {
    assert.equal(nodePackageLocation(loose), null, loose);
  }
});

test("an unreadable checkout is an observation failure, never clean", async (t) => {
  const path = fixture(t);
  const result = await inspectPooledCheckInputs(join(path, "missing"));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "observation");
  assert.match(result.reason, /inspection could not complete/);
});

test("an unreadable ignored directory rejects Git's successful but incomplete scan", async (t) => {
  const path = fixture(t);
  const hidden = join(path, ".local");
  mkdirSync(hidden);
  writeFileSync(join(hidden, "diagnostic.go"), "package old\n");
  chmodSync(hidden, 0);
  try {
    const result = await inspectPooledCheckInputs(path);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.category, "observation");
    assert.match(result.reason, /inspection could not complete/);
    assert.match(result.reason, /Permission denied/i);
  } finally {
    chmodSync(hidden, 0o700);
  }
  assert.equal(readFileSync(join(hidden, "diagnostic.go"), "utf8"), "package old\n");
});

for (const variable of ["GIT_LITERAL_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) {
  test(`inherited ${variable} cannot change the Go source scan`, async (t) => {
    const path = fixture(t);
    mkdirSync(join(path, ".local"));
    writeFileSync(join(path, ".local/diagnostic.go"), "package old\n");
    const previous = process.env[variable];
    process.env[variable] = "1";
    try {
      const result = await inspectPooledCheckInputs(path);
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.category, "state");
      assert.match(result.reason, /\.local\/diagnostic\.go/);
    } finally {
      if (previous === undefined) delete process.env[variable];
      else process.env[variable] = previous;
    }
  });
}

test("inherited Git selectors cannot redirect the contamination scan", async (t) => {
  const path = fixture(t);
  writeFileSync(join(path, "diagnostic.go"), "broken\n");
  const previous = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = join(path, "missing-index");
  const previousDir = process.env.GIT_DIR;
  process.env.GIT_DIR = join(path, "missing-git-dir");
  try {
    const result = await inspectPooledCheckInputs(path);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.category, "state");
      assert.match(result.reason, /diagnostic\.go/);
    }
  } finally {
    if (previous === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = previous;
    if (previousDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previousDir;
  }
});
