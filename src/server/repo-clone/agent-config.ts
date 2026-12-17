// What a fresh clone configures for the first agent dispatched into it (guard rail G6). Dispatched
// Claude Code sessions load the project's `.claude/settings.json` and `.claude/settings.local.json`,
// whose hooks run shell commands, and every harness reads `AGENTS.md` and `CLAUDE.md`; none of it
// is Mission Control's to judge, so the clone's success state only lists what is there.
//
// Nothing here follows a symlink, but a symlink is not hidden either: a harness reads the file
// through the link, so a settings file that is a link is listed, marked `symlink`, and reported as
// defining hooks, because its target is exactly what must not be read here.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { RepoCloneAgentConfig, RepoCloneAgentConfigKind } from "@shared/repo-clone.ts";

const MAX_READ_BYTES = 64 * 1024;

type Entry = { kind: RepoCloneAgentConfigKind; segments: string[]; directory?: true; settings?: true };

const ENTRIES: Entry[] = [
  { kind: "claude-settings", segments: [".claude", "settings.json"], settings: true },
  { kind: "claude-local-settings", segments: [".claude", "settings.local.json"], settings: true },
  { kind: "mcp-config", segments: [".mcp.json"] },
  { kind: "agents-md", segments: ["AGENTS.md"] },
  { kind: "claude-md", segments: ["CLAUDE.md"] },
  { kind: "codex-config", segments: [".codex"], directory: true },
];

/**
 * Whether the entry is there: `plain` when every part is a real file or folder, `symlink` when the
 * entry or a folder above it is a link (even a dangling one: the harness resolves it, we do not),
 * `absent` otherwise.
 */
function presence(root: string, segments: readonly string[], directory: boolean): "plain" | "symlink" | "absent" {
  let at = root;
  for (const [index, segment] of segments.entries()) {
    at = join(at, segment);
    let stat;
    try {
      stat = lstatSync(at);
    } catch {
      return "absent";
    }
    if (stat.isSymbolicLink()) return "symlink";
    const last = index === segments.length - 1;
    if (last ? (directory ? !stat.isDirectory() : !stat.isFile()) : !stat.isDirectory()) return "absent";
  }
  return "plain";
}

/** Whether a settings file defines a non-empty `hooks`, read at most 64 KiB and never through a link. */
function definesHooks(path: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) return false;
    const buffer = Buffer.alloc(MAX_READ_BYTES);
    const read = readSync(fd, buffer, 0, MAX_READ_BYTES, 0);
    const text = buffer.subarray(0, read).toString("utf8");
    try {
      const parsed: unknown = JSON.parse(text);
      const hooks = parsed && typeof parsed === "object" ? (parsed as { hooks?: unknown }).hooks : undefined;
      return hooks !== null && typeof hooks === "object" && Object.keys(hooks).length > 0;
    } catch {
      // Not valid JSON, or cut at the read limit with whatever follows unread: the notice's job is
      // to warn, so a file that may hold hooks beyond what was read is reported as holding them.
      return read >= MAX_READ_BYTES || /"hooks"\s*:/.test(text);
    }
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The agent configuration `root` carries, in a fixed order, each with its absolute path. */
export function detectAgentConfig(root: string): RepoCloneAgentConfig[] {
  const found: RepoCloneAgentConfig[] = [];
  for (const entry of ENTRIES) {
    const where = presence(root, entry.segments, entry.directory === true);
    if (where === "absent") continue;
    const path = join(root, ...entry.segments);
    found.push({
      kind: entry.kind,
      label: entry.segments.join("/") + (entry.directory ? "/" : ""),
      path,
      // A link's target is never read, so for a settings file it is assumed to hold hooks.
      definesHooks: entry.settings ? (where === "symlink" ? true : definesHooks(path)) : false,
      symlink: where === "symlink",
    });
  }
  return found;
}
