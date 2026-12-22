// The daemon's shaper revisions: compared by the dashboard, never recomputable outside the daemon.

import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { canonicalJson, ShapingConfigSchema, StoredShaperSchema } from "../src/shared/shaping.ts";
import { daemonShapingView, shapingReviser } from "../src/server/shaping/revisions.ts";

const REVISIONS = fileURLToPath(new URL("../src/server/shaping/revisions.ts", import.meta.url));

// An entry this build cannot run, with a value in a field the view never shows.
const hidden = (secret: string) => StoredShaperSchema.parse({
  id: "future", label: "Future", stage: "audit", transport: { type: "grpc", endpoint: "dns:///future" }, note: secret,
});

test("a revision is 16 hex digits, stable within the daemon, and changes with a field the view hides", () => {
  const revision = shapingReviser([hidden("first")]);
  assert.match(revision, /^[0-9a-f]{16}$/);
  assert.equal(shapingReviser([hidden("first")]), revision, "the same entries, the same revision");
  assert.notEqual(shapingReviser([hidden("second")]), revision, "a hidden field still changes it");
  const view = daemonShapingView(ShapingConfigSchema.parse({ shapers: [hidden("first")] }));
  assert.equal(view.revisions.future, revision, "the view publishes the daemon's revision");
  assert.equal(JSON.stringify(view).includes("first"), false, "and never the hidden value");
});

test("a revision cannot be recomputed from the entry without the daemon's key", () => {
  const entries = [hidden("guess-me")];
  const revision = shapingReviser(entries);
  // An unkeyed digest of exactly what is stored, which anyone knowing the rest of the envelope
  // could compute for each guess, does not produce it.
  for (const algorithm of ["sha256", "sha1", "md5"]) {
    assert.notEqual(createHash(algorithm).update(canonicalJson(entries)).digest("hex").slice(0, 16), revision, algorithm);
  }
  // Another process running the same code over the same entries derives a different revision:
  // the key is the daemon process's own and is never written anywhere.
  const script = [
    `const { shapingReviser } = await import(${JSON.stringify(REVISIONS)});`,
    `process.stdout.write(shapingReviser(${JSON.stringify(entries)}));`,
  ].join("\n");
  const elsewhere = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8" });
  assert.match(elsewhere, /^[0-9a-f]{16}$/);
  assert.notEqual(elsewhere, revision);
});

// ---------------------------------------------------------------------------------------------
// Definition hashes: the review dialog compares them with a launch's record.

const filesShaper = (id: string, label = "Repo files") => StoredShaperSchema.parse({
  id, label, stage: "gather", transport: { type: "builtin", builtin: "repository-files", options: { include: [{ path: "docs/guide.md" }] } },
});

test("the view's definition hash for a known shaper is the hash a launch records for it", async () => {
  const { shaperSha256 } = await import("../src/server/shaping/engine.ts");
  const { storedDefinitionSha256 } = await import("../src/server/shaping/definition-hash.ts");
  const stored = filesShaper("files");
  const view = daemonShapingView(ShapingConfigSchema.parse({ shapers: [stored] }));
  assert.match(view.definitions!.files!, /^[0-9a-f]{64}$/);
  assert.equal(view.definitions!.files, shaperSha256({ stored, sha256: null }), "the record's hash and the view's are one derivation");
  assert.equal(view.definitions!.files, storedDefinitionSha256(stored));
  assert.equal(
    view.definitions!.files,
    createHash("sha256").update(canonicalJson(stored)).digest("hex"),
    "the hash of the stored entry's canonical JSON",
  );
  assert.notEqual(
    daemonShapingView(ShapingConfigSchema.parse({ shapers: [filesShaper("files", "Renamed")] })).definitions!.files,
    view.definitions!.files,
    "a change to the stored entry changes it",
  );
});

test("an unsupported entry and a repeat of an id have no definition hash", () => {
  const view = daemonShapingView(ShapingConfigSchema.parse({
    shapers: [filesShaper("files"), hidden("secret"), filesShaper("files", "Repeat")],
  }));
  assert.deepEqual(Object.keys(view.definitions!), ["files"], "only the known owner of an id has one");
  assert.equal(view.definitions!.files, daemonShapingView(ShapingConfigSchema.parse({ shapers: [filesShaper("files")] })).definitions!.files, "and a repeat never changes the owner's");
  assert.equal(JSON.stringify(view.definitions).includes("secret"), false);
});

test("an inherited property name is never read as a definition hash", async () => {
  const { shapingViewDefinition } = await import("../src/shared/shaping.ts");
  const view = daemonShapingView(ShapingConfigSchema.parse({ shapers: [filesShaper("files")] }));
  assert.equal(shapingViewDefinition(view, "constructor"), null);
  assert.equal(shapingViewDefinition(view, "files"), view.definitions!.files);
  assert.equal(shapingViewDefinition({}, "files"), null, "a view from an older daemon has no map");
  assert.equal(shapingViewDefinition({ definitions: ["x"] }, "0"), null, "an array is not a map");
  assert.equal(shapingViewDefinition({ definitions: { files: 3 } }, "files"), null, "only a string counts");
});
