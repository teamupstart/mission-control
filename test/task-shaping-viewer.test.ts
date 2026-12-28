// "Context this session received" as a tabbed review: the pure rules behind Open file (which
// definition ran, which files it reads, whether the worktree is there), the read-only open in
// Files, and the markup each piece draws. Whether it works end to end is
// `e2e/specs/task-shaping-viewer.spec.ts`'s.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ShapingConfigSchema,
  StoredShaperSchema,
  type DiscoveredShaper,
  type Shaper,
  type ShapingConfigView,
  type ShapingShaperSummary,
} from "../src/shared/shaping.ts";
import type { SessionFileDocument } from "../src/shared/types.ts";
import { daemonShapingView } from "../src/server/shaping/revisions.ts";
import { storedDefinitionSha256 } from "../src/server/shaping/definition-hash.ts";
import {
  currentRepositoryFiles,
  definitionMatch,
  repositoryFilesReads,
  shaperReach,
} from "../src/web/lib/shaping-settings.ts";
import {
  applyFileLoadSuccess,
  applyFileRecheck,
  applyReadOnlyRequest,
  isBufferEditable,
  sessionCheckoutIsGone,
  type FileBuffer,
  type SessionFilesState,
} from "../src/web/lib/sessionFiles.ts";
import { Highlighted } from "../src/web/components/Highlighted.tsx";
import { isMultiRepository } from "../src/web/components/ShapingChip.tsx";
import {
  DeliveredText,
  deliveredHits,
  FILES_CHANGED_WORDS,
  FILES_UNCONFIRMED_WORDS,
  offersOpen,
  PRIMARY_COPY_WORDS,
  ShaperFiles,
  ShapingViewerPanel,
  ShapingViewerTabs,
  viewerTabs,
  WORKTREE_GONE_WORDS,
} from "../src/web/components/ShapingViewerTabs.tsx";

const filesEntry = (id: string, paths: string[], extra: Record<string, unknown> = {}) => ({
  id, label: `Files ${id}`, stage: "gather",
  transport: {
    type: "builtin", builtin: "repository-files",
    options: { include: paths.map((path) => ({ path })), ...extra },
  },
});

function viewOf(...entries: unknown[]): ShapingConfigView {
  return daemonShapingView(ShapingConfigSchema.parse({ shapers: entries.map((entry) => StoredShaperSchema.parse(entry)) }));
}

const ran = (id: string, sha256: string | null): Pick<ShapingShaperSummary, "id" | "sha256"> => ({ id, sha256 });

function manifest(id: string, paths: string[]): NonNullable<DiscoveredShaper["shaper"]> {
  return {
    ...(viewOf(filesEntry(id, paths)).shapers[0] as Shaper),
    enabled: true,
  } as NonNullable<DiscoveredShaper["shaper"]>;
}

function folder(id: string, paths: string[], over: Partial<DiscoveredShaper> = {}): DiscoveredShaper {
  return { id, path: `/shapers/${id}`, state: "ok", problem: null, sha256: `manifest-${id}-${paths.join(",")}`, shaper: manifest(id, paths), ...over };
}

// ---------------------------------------------------------------------------------------------
// Which files a repository-files shaper reads, and whether it is the definition that ran.

test("repositoryFilesReads lists the include paths, then the summary and facts, and shaperReach reads the same list", () => {
  const view = viewOf(
    filesEntry("files", ["docs/a.md", "docs/b.md"], { summary: "SUMMARY.md", facts: "facts.json" }),
    filesEntry("none", []),
    { id: "cmd", label: "Command", stage: "gather", transport: { type: "command", command: "/usr/bin/true", args: [] } },
  );
  const [files, none, command] = view.shapers as Shaper[];
  assert.deepEqual(repositoryFilesReads(files!), ["docs/a.md", "docs/b.md", "SUMMARY.md", "facts.json"]);
  assert.deepEqual(repositoryFilesReads(none!), []);
  assert.equal(repositoryFilesReads(command!), null, "a shaper that is not repository-files has no list");
  assert.deepEqual(shaperReach(files!), [
    { label: "Built in", value: "repository-files" },
    { label: "Reads", value: "docs/a.md, docs/b.md, SUMMARY.md, facts.json" },
  ]);
  assert.deepEqual(shaperReach(none!), [{ label: "Built in", value: "repository-files" }, { label: "Reads", value: "No files" }]);
});

test("a registered shaper matches while its stored definition hashes to what the launch recorded", () => {
  const entry = filesEntry("files", ["docs/a.md"]);
  const view = viewOf(entry);
  const recorded = storedDefinitionSha256(StoredShaperSchema.parse(entry));
  assert.equal(definitionMatch({ config: view, discovered: [] }, ran("files", recorded)), "match");
  assert.deepEqual(currentRepositoryFiles({ config: view, discovered: [] }, "files"), ["docs/a.md"]);

  const edited = viewOf(filesEntry("files", ["docs/a.md", "docs/new.md"]));
  assert.equal(definitionMatch({ config: edited, discovered: [] }, ran("files", recorded)), "changed");
  assert.deepEqual(currentRepositoryFiles({ config: edited, discovered: [] }, "files"), ["docs/a.md", "docs/new.md"], "the files it reads now");
});

test("a folder shaper matches on the manifest hash only while it is ok and no registered shaper owns the id", () => {
  const found = folder("found", ["docs/a.md"]);
  const sources = { config: viewOf(), discovered: [found] };
  assert.equal(definitionMatch(sources, ran("found", found.sha256)), "match");
  assert.deepEqual(currentRepositoryFiles(sources, "found"), ["docs/a.md"]);

  const edited = folder("found", ["docs/a.md", "docs/more.md"]);
  assert.equal(definitionMatch({ config: sources.config, discovered: [edited] }, ran("found", found.sha256)), "changed");

  for (const state of ["invalid", "refused", "shadowed"] as const) {
    const unusable = folder("found", ["docs/a.md"], { state });
    assert.equal(definitionMatch({ config: sources.config, discovered: [unusable] }, ran("found", found.sha256)), "unknown", state);
    assert.equal(currentRepositoryFiles({ config: sources.config, discovered: [unusable] }, "found"), null, state);
  }

  // A registered shaper now owns the id: that one runs, so a folder launch's hash no longer matches it.
  const shadowing = { config: viewOf(filesEntry("found", ["other.md"])), discovered: [found] };
  assert.equal(definitionMatch(shadowing, ran("found", found.sha256)), "changed");
  assert.deepEqual(currentRepositoryFiles(shadowing, "found"), ["other.md"], "the registered definition's files, not the folder's");
});

test("the definition is unknown when either hash is missing, the shaper is gone or the entry cannot run", () => {
  const entry = filesEntry("files", ["docs/a.md"]);
  const recorded = storedDefinitionSha256(StoredShaperSchema.parse(entry));
  const view = viewOf(entry);
  // A daemon older than the map sends none.
  const { definitions: _map, ...older } = view;
  assert.equal(definitionMatch({ config: older, discovered: [] }, ran("files", recorded)), "unknown");
  assert.equal(definitionMatch({ config: view, discovered: [] }, ran("files", null)), "unknown", "the record carries no hash");
  assert.equal(definitionMatch({ config: view, discovered: [] }, ran("gone", recorded)), "unknown", "the shaper is gone");
  assert.equal(definitionMatch({ config: null, discovered: [] }, ran("files", recorded)), "unknown", "the config could not be read");
  const unsupported = viewOf({ id: "files", label: "Future", stage: "audit", transport: { type: "grpc", endpoint: "dns:///x" } });
  assert.equal(definitionMatch({ config: unsupported, discovered: [] }, ran("files", recorded)), "unknown", "an unsupported owner cannot run");
  assert.equal(currentRepositoryFiles({ config: unsupported, discovered: [] }, "files"), null);
  // The files are still listed for a daemon with no map: only the match is unknown.
  assert.deepEqual(currentRepositoryFiles({ config: older, discovered: [] }, "files"), ["docs/a.md"]);
});

test("a repeat of an id never shifts which definition is current", () => {
  const first = filesEntry("files", ["docs/a.md"]);
  const view = viewOf(first, filesEntry("files", ["docs/repeat.md"]));
  const recorded = storedDefinitionSha256(StoredShaperSchema.parse(first));
  assert.equal(definitionMatch({ config: view, discovered: [] }, ran("files", recorded)), "match");
  assert.deepEqual(currentRepositoryFiles({ config: view, discovered: [] }, "files"), ["docs/a.md"]);
});

test("Open is offered only for a match with files, and only when the surface can open one", () => {
  const rows = [{ match: "match" as const, files: ["a.md"] }];
  assert.equal(offersOpen(rows, true), true);
  assert.equal(offersOpen(rows, false), false, "no opener");
  assert.equal(offersOpen([{ match: "match", files: [] }], true), false, "nothing to open");
  assert.equal(offersOpen([{ match: "changed", files: ["a.md"] }, { match: "unknown", files: null }], true), false);
});

// ---------------------------------------------------------------------------------------------
// The worktree check.

test("only the daemon's own 404 says the checkout is gone", () => {
  assert.equal(sessionCheckoutIsGone({ ok: false, error: "session checkout is unavailable", status: 404 }), true);
  assert.equal(sessionCheckoutIsGone({ ok: false, error: "no such session", status: 404 }), true);
  assert.equal(sessionCheckoutIsGone({ ok: false, error: "HTTP 404", status: 404 }), false, "some other 404");
  assert.equal(sessionCheckoutIsGone({ ok: false, error: "session checkout is unavailable", status: 500 }), false);
  assert.equal(sessionCheckoutIsGone({ ok: false, error: "Failed to fetch" }), false, "the daemon never answered");
  assert.equal(sessionCheckoutIsGone({ ok: true }), false);
});

// ---------------------------------------------------------------------------------------------
// The read-only open in Files.

function doc(path: string, over: Partial<SessionFileDocument> = {}): SessionFileDocument {
  return {
    path, kind: "text", text: "hello", size: 5, mtime: 1, revision: "r1", editable: true, error: null, ...over,
  } as SessionFileDocument;
}

function state(over: Partial<SessionFilesState> = {}): SessionFilesState {
  return { files: [], listState: "ready", listError: null, selectedPath: null, openError: null, mode: "editor", buffers: {}, ...over };
}

function loaded(path: string, saveState: FileBuffer["saveState"] = "saved", text = "hello"): FileBuffer {
  return { document: doc(path), text, savedText: "hello", saveState, error: null, conflict: null };
}

test("a read-only request makes the loaded document a readonly buffer whatever the server says is editable", () => {
  const asked = applyReadOnlyRequest(state(), "docs/a.md", true);
  const next = applyFileLoadSuccess(asked, "docs/a.md", doc("docs/a.md"), true);
  const buffer = next.buffers["docs/a.md"]!;
  assert.equal(buffer.document.editable, true, "the server allows it");
  assert.equal(buffer.saveState, "readonly", "this open does not");
  assert.equal(isBufferEditable(buffer), false);
  // A document the server marks read only stays so.
  assert.equal(applyFileLoadSuccess(state(), "x.md", doc("x.md", { editable: false }), true).buffers["x.md"]!.saveState, "readonly");
  // Without a request, an editable document is saved and editable, as before.
  const plain = applyFileLoadSuccess(state(), "docs/a.md", doc("docs/a.md"), true).buffers["docs/a.md"]!;
  assert.equal(plain.saveState, "saved");
  assert.equal(isBufferEditable(plain), true);
});

test("a re-check of a read-only buffer keeps it read only", () => {
  const asked = applyReadOnlyRequest(state({ buffers: { "docs/a.md": loaded("docs/a.md") } }), "docs/a.md", true);
  assert.equal(asked.buffers["docs/a.md"]!.saveState, "readonly", "a loaded buffer is switched at once");
  const rechecked = applyFileRecheck(asked, "docs/a.md", "r1", {
    ok: true, unchanged: false, file: doc("docs/a.md", { revision: "r2", text: "newer" }),
  } as Parameters<typeof applyFileRecheck>[3]);
  assert.equal(rechecked.buffers["docs/a.md"]!.saveState, "readonly");
  assert.equal(rechecked.buffers["docs/a.md"]!.text, "newer");
});

test("a buffer holding unsaved edits is never switched to read only, and the path is not remembered as read only", () => {
  for (const saveState of ["modified", "saving", "offline", "failed", "conflict"] as const) {
    const dirty = state({ buffers: { "docs/a.md": loaded("docs/a.md", saveState, "my edits") } });
    const next = applyReadOnlyRequest(dirty, "docs/a.md", true);
    assert.equal(next, dirty, `${saveState}: opened as it is`);
    assert.equal(next.buffers["docs/a.md"]!.text, "my edits");
    // And a later load does not turn the edits read only either.
    const reloaded = applyFileLoadSuccess(next, "docs/a.md", doc("docs/a.md"), true);
    assert.equal(reloaded.buffers["docs/a.md"]!.saveState, saveState);
  }
});

test("opening the same path another way ends the request and the document is editable again", () => {
  let current = applyReadOnlyRequest(state(), "docs/a.md", true);
  current = applyFileLoadSuccess(current, "docs/a.md", doc("docs/a.md"), true);
  assert.equal(current.buffers["docs/a.md"]!.saveState, "readonly");
  // The Files list, a conversation link or a diff opens it with no request.
  current = applyReadOnlyRequest(current, "docs/a.md", false);
  assert.equal(current.readOnlyPaths?.["docs/a.md"], undefined, "the request is gone");
  current = applyFileLoadSuccess(current, "docs/a.md", doc("docs/a.md"), true);
  assert.equal(current.buffers["docs/a.md"]!.saveState, "saved");
  assert.equal(isBufferEditable(current.buffers["docs/a.md"]!), true);
  // Ending a request nobody made changes nothing.
  assert.equal(applyReadOnlyRequest(current, "other.md", false), current);
});

test("a read-only request is for its own path and does not touch another buffer", () => {
  const other = loaded("other.md");
  const next = applyReadOnlyRequest(state({ buffers: { "other.md": other } }), "docs/a.md", true);
  assert.equal(next.buffers["other.md"], other);
  assert.deepEqual(next.readOnlyPaths, { "docs/a.md": true });
});

// ---------------------------------------------------------------------------------------------
// The markup.

test("the tablist names the tabs, marks the current one and shows Skills only when there are skills", () => {
  assert.deepEqual(viewerTabs({}), ["delivered", "shapers"]);
  assert.deepEqual(viewerTabs({ skills: [] }), ["delivered", "shapers"]);
  const withSkills = viewerTabs({ skills: [{ name: "plan" }] as never });
  assert.deepEqual(withSkills, ["delivered", "shapers", "skills"]);
  const html = renderToStaticMarkup(createElement(ShapingViewerTabs, { tabs: withSkills, current: "shapers", onChoose: () => undefined }));
  assert.match(html, /role="tablist"[^>]*aria-label="Context sections"/);
  assert.match(html, /class="modal-bleed task-context-tabs"/);
  const tab = (name: string) => html.match(new RegExp(`<button[^>]*role="tab"[^>]*>${name}</button>`))?.[0] ?? "";
  assert.match(tab("Shapers"), /aria-selected="true"/);
  assert.match(tab("Shapers"), /tabindex="0"/);
  assert.match(tab("Delivered text"), /aria-selected="false"/);
  assert.match(tab("Delivered text"), /tabindex="-1"/);
  assert.match(tab("Skills"), /aria-selected="false"/);
  const panel = renderToStaticMarkup(ShapingViewerPanel({ tab: "shapers", children: "x" }));
  assert.match(panel, /role="tabpanel"[^>]*aria-labelledby="task-context-tab-shapers"/);
  assert.match(html, /aria-controls="task-context-panel-shapers"/);
  assert.match(panel, /id="task-context-panel-shapers"/);
  assert.equal(renderToStaticMarkup(createElement(ShapingViewerTabs, { tabs: viewerTabs({}), current: "delivered", onChoose: () => undefined })).includes("Skills"), false);
});

const noop = () => undefined;

test("the delivered text is drawn exactly as stored, with find closed or open", () => {
  const stored = "## Task context\n\n<b>raw</b> & \"quoted\"\n\n  indented\n";
  const closed = renderToStaticMarkup(createElement(DeliveredText, { text: stored, findOpen: false, onFindOpen: noop, onFindClose: noop }));
  const pre = closed.match(/<pre[^>]*>([\s\S]*)<\/pre>/)!;
  assert.match(closed, /aria-label="Delivered text"/);
  assert.equal(pre[1], "## Task context\n\n&lt;b&gt;raw&lt;/b&gt; &amp; &quot;quoted&quot;\n\n  indented\n", "the string, escaped and nothing more");
  assert.match(closed, />Copy text</);
  assert.match(closed, />Find</);
  assert.equal(closed.includes("role=\"searchbox\""), false, "find mounts on demand");
  const open = renderToStaticMarkup(createElement(DeliveredText, { text: stored, findOpen: true, onFindOpen: noop, onFindClose: noop }));
  assert.match(open, /role="searchbox"[^>]*aria-label="Find in delivered text"/);
  assert.match(open, /<pre[^>]*>## Task context/, "an empty query leaves the text as it is");
});

test("find marks every match and changes none of the text", () => {
  const stored = "Alpha beta ALPHA\nalpha";
  assert.deepEqual(deliveredHits(stored, "alpha", false).map((hit) => [hit.start, hit.end]), [[0, 5], [11, 16], [17, 22]]);
  assert.deepEqual(deliveredHits(stored, "alpha", true).map((hit) => [hit.start, hit.end]), [[17, 22]], "case sensitive");
  assert.deepEqual(deliveredHits(stored, "", false), []);
  assert.deepEqual(deliveredHits(stored, "(", false), [], "a query is literal, never a pattern");
  const hits = deliveredHits(stored, "alpha", false);
  const html = renderToStaticMarkup(createElement(Highlighted, { text: stored, hits, currentKey: hits[1]!.key }));
  assert.equal((html.match(/<mark /g) ?? []).length, 3);
  assert.equal((html.match(/is-current/g) ?? []).length, 1);
  assert.equal(html.replace(/<[^>]+>/g, ""), stored, "the drawn text is the stored text");
});

function filesMarkup(props: Partial<Parameters<typeof ShaperFiles>[0]> = {}): string {
  return renderToStaticMarkup(createElement(ShaperFiles, {
    label: "Repo files", files: ["docs/a.md", "SUMMARY.md"], match: "match", worktree: "present", multiRepository: false, onOpen: noop, ...props,
  }));
}

test("a matching definition lists each file with Open", () => {
  const html = filesMarkup();
  assert.match(html, /aria-label="Files Repo files reads"/);
  assert.match(html, /<code>docs\/a\.md<\/code>/);
  assert.equal((html.match(/>Open<\/button>/g) ?? []).length, 2);
  assert.match(html, /aria-label="Open docs\/a\.md"/);
  assert.equal(html.includes("disabled"), false);
  assert.equal(html.includes(WORKTREE_GONE_WORDS), false);
  assert.equal(html.includes(PRIMARY_COPY_WORDS), false, "a single-repository task says nothing about copies");
});

test("a changed definition lists the files it reads now without Open, under its reason", () => {
  const html = filesMarkup({ match: "changed" });
  assert.match(html, /<code>docs\/a\.md<\/code>/);
  assert.equal(html.includes(">Open<"), false);
  assert.ok(html.includes(FILES_CHANGED_WORDS));
  assert.equal(FILES_CHANGED_WORDS, "This shaper changed since this launch. It reads these files now.");
});

test("an unconfirmable definition lists nothing and says it cannot confirm", () => {
  const html = filesMarkup({ match: "unknown" });
  assert.ok(html.includes(FILES_UNCONFIRMED_WORDS));
  assert.equal(FILES_UNCONFIRMED_WORDS, "Mission Control cannot confirm this is the definition that ran.");
  assert.equal(html.includes("docs/a.md"), false);
  assert.equal(html.includes(">Open<"), false);
});

test("a gone worktree disables Open with its reason, and a surface with no opener draws no Open", () => {
  const gone = filesMarkup({ worktree: "gone" });
  assert.equal((gone.match(/<button[^>]*disabled/g) ?? []).length, 2, "both buttons are disabled");
  assert.ok(gone.includes("This session&#x27;s worktree is gone."));
  assert.equal(WORKTREE_GONE_WORDS, "This session's worktree is gone.");
  const checking = filesMarkup({ worktree: "checking" });
  assert.equal((checking.match(/<button[^>]*disabled/g) ?? []).length, 2, "disabled until the check answers");
  assert.equal(checking.includes(WORKTREE_GONE_WORDS), false, "and says nothing it does not know");
  const none = filesMarkup({ onOpen: undefined });
  assert.equal(none.includes(">Open<"), false);
  assert.match(none, /<code>docs\/a\.md<\/code>/);
});

test("a multi-repository task says Open shows the primary repository's copy", () => {
  assert.ok(filesMarkup({ multiRepository: true }).includes("Open shows the primary repository&#x27;s copy."));
  assert.equal(PRIMARY_COPY_WORDS, "Open shows the primary repository's copy.");
  assert.equal(filesMarkup({ multiRepository: true, worktree: "gone" }).includes("primary repository"), false, "nothing to open, nothing to qualify");
});

test("Open asks for a read-only open of the exact path, never one parsed for a line number", () => {
  const calls: Array<[string, unknown]> = [];
  const tree = ShaperFiles({
    label: "Repo files", files: ["notes:12.md"], match: "match", worktree: "present", multiRepository: false,
    onOpen: (path, options) => calls.push([path, options]),
  });
  const clickers: Array<() => void> = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const props = (node as { props?: { children?: unknown; onClick?: () => void } }).props;
    if (props?.onClick) clickers.push(props.onClick);
    for (const child of Array.isArray(props?.children) ? props.children : [props?.children]) walk(child);
  };
  walk(tree);
  assert.equal(clickers.length, 1);
  clickers[0]!();
  assert.deepEqual(calls, [["notes:12.md", { readOnly: true }]]);
});

test("a task is multi-repository when its summary lists several repositories, primary included", () => {
  // `TaskSummary.repoPrs` is empty for a single-repository task and has one entry per repository,
  // primary first, otherwise: with or without a pull request yet.
  assert.equal(isMultiRepository({ task: null }), false);
  assert.equal(isMultiRepository({ task: { repoPrs: [] } as never }), false);
  assert.equal(isMultiRepository({ task: { repoPrs: [{}, {}] } as never }), true);
  assert.equal(isMultiRepository({ task: {} as never }), false, "a summary from before the field existed");
});

test("a file named like an inherited property is never read as a read-only request", () => {
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    // Some other file was opened read only, so the map exists.
    const asked = applyReadOnlyRequest(state(), "docs/a.md", true);
    // The inherited name, opened normally: nothing to end, and the loaded buffer is editable.
    assert.equal(applyReadOnlyRequest(asked, name, false), asked, `${name}: no request to end`);
    const loadedNormally = applyFileLoadSuccess(asked, name, doc(name), true).buffers[name]!;
    assert.equal(loadedNormally.saveState, "saved", `${name}: opened normally stays editable`);
    assert.equal(isBufferEditable(loadedNormally), true);
    // And asked for by name it is read only, then ended by a normal open of the same name.
    const named = applyReadOnlyRequest(asked, name, true);
    assert.equal(applyFileLoadSuccess(named, name, doc(name), true).buffers[name]!.saveState, "readonly", `${name}: asked read only`);
    const ended = applyReadOnlyRequest(named, name, false);
    assert.equal(applyFileLoadSuccess(ended, name, doc(name), true).buffers[name]!.saveState, "saved", `${name}: ended`);
  }
});

test("find highlights thousands of matches, one mark each, with exactly one current", () => {
  const stored = "e".repeat(20_000);
  const hits = deliveredHits(stored, "e", false);
  assert.equal(hits.length, 20_000);
  const html = renderToStaticMarkup(createElement(Highlighted, { text: stored, hits, currentKey: hits[12_345]!.key }));
  assert.equal((html.match(/<mark /g) ?? []).length, 20_000);
  assert.equal((html.match(/is-current/g) ?? []).length, 1);
  assert.ok(html.includes(`data-find-key="${hits[12_345]!.key}"`));
  assert.equal(html.replace(/<[^>]+>/g, ""), stored, "the drawn text is the stored text");
});
