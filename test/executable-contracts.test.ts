import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import ts from "typescript";

import { EXECUTABLE_IDS } from "../src/shared/executables.ts";
import {
  EXECUTABLE_SPECS,
  FIXED_OS_EXECUTABLES,
} from "../src/server/executables/catalog.ts";

const ROOT = join(import.meta.dirname, "..");

const CHILD_PROCESS_METHODS = new Set([
  "exec",
  "execFile",
  "execFileSync",
  "execSync",
  "fork",
  "spawn",
  "spawnSync",
]);

interface ExternalCall {
  operation: string;
  command: string;
  line: number;
}

interface ChildProcessBoundary {
  operation: string;
  command: string;
  contract:
    | "bootstrap-login-shell"
    | "current-runtime"
    | "fixed-os-utility"
    | "locator-result"
    | "verified-migration-source"
    | "operator-command"
    | "resolved-path-parameter"
    | "test-provider";
  reason: string;
}

/**
 * Every direct `node:child_process` call, declared at call granularity rather than by a
 * self-attested source comment. The syntax-tree scan below must find this exact multiset.
 */
const CHILD_PROCESS_BOUNDARIES: Readonly<Record<string, readonly ChildProcessBoundary[]>> = {
  "src/cli/claude-cli.ts": [
    { operation: "execFile", command: "executable", contract: "resolved-path-parameter", reason: "mctl runs the claude CLI that findClaude resolved (MISSION_CLAUDE_BIN, PATH or a known install place) for its version, plugin list, install and validate calls; the CLI has no locator snapshot and uses no shell" },
  ],
  "src/cli/present/prompt.ts": [
    { operation: "spawn", command: "executable", contract: "operator-command", reason: "mctl opens the editor the operator named in VISUAL or EDITOR on a private temporary file; the command is the operator's own, run directly with no shell" },
  ],
  "src/server/background-service-routes.ts": [
    { operation: "spawn", command: "process.execPath", contract: "current-runtime", reason: "the bundled launchd removal worker uses the daemon runtime in Node mode to finish verification after bootout" },
  ],
  "src/pi/mcp-client.ts": [
    { operation: "spawn", command: "runtime.command", contract: "current-runtime", reason: "Pi runs Mission's bridge with the daemon-owned runtime descriptor; explicit custom bridge overrides retain Pi's runtime" },
  ],
  "src/main/startup-handover.ts": [
    { operation: "spawnSync", command: "executable", contract: "fixed-os-utility", reason: "Launch Services hands a launch to this account's installed app before the locator snapshot exists" },
  ],
  "src/cli/open/system-opener.ts": [
    { operation: "spawn", command: "executable", contract: "fixed-os-utility", reason: "mctl open hands a link to Launch Services or xdg-open at their fixed OS paths without waiting for the browser they start; a failing launcher means the link is printed instead" },
    { operation: "execFile", command: "executable", contract: "fixed-os-utility", reason: "mctl open asks pgrep, at its fixed OS path, whether the desktop app is running; a missing tool means it is not" },
  ],
  "src/main/mctl-shim.ts": [
    { operation: "execFile", command: "executable", contract: "fixed-os-utility", reason: "Spotlight, at its fixed OS path, says where a moved app is; the answer is only a place to look and a missing tool means no extra place is tried" },
  ],
  "src/main/binary-enrollment.ts": [
    { operation: "spawn", command: "executable", contract: "fixed-os-utility", reason: "OS-provided Bash launches the verified app's binary-install bootstrap before daemon startup without a host Node runtime or locator snapshot" },
  ],
  "src/main/integrations.ts": [
    { operation: "execFileSync", command: "executable.path", contract: "locator-result", reason: "resolved integration CLI removal" },
    { operation: "execFileSync", command: "executable.path", contract: "locator-result", reason: "resolved integration CLI registration" },
  ],
  "src/main/migration-integration-ports.ts": [
    { operation: "execFileSync", command: "command.path", contract: "locator-result", reason: "Migration MCP inspection uses the configured harness CLI and its resolved child environment." },
    { operation: "execFile", command: 'join(plan.source, "Contents/MacOS/Mission Control")', contract: "verified-migration-source", reason: "Login cleanup launches the retained source only after validating its pinned bundle identity; its nonce-bound entry exits before runtime startup." },
  ],
  "src/main/update-binary-download.ts": [
    { operation: "spawn", command: "options.command", contract: "resolved-path-parameter", reason: "binary transport receives the locator-selected GitHub CLI path and child environment" },
  ],
  "src/main/update-binary-platform.ts": [
    { operation: "execFileSync", command: "command", contract: "fixed-os-utility", reason: "bounded OS version, architecture and plist reads use fixed macOS utilities" },
  ],
  "src/main/update-binary.ts": [
    { operation: "fork", command: "options.worker", contract: "current-runtime", reason: "bundled binary preparation worker explicitly forks with process.execPath and Electron run-as-node, without a host Node lookup" },
  ],
  "src/main/update-build.ts": [
    { operation: "spawn", command: "request.node", contract: "current-runtime", reason: "absolute runtime selected by Electron" },
  ],
  "src/main/updater.ts": [
    { operation: "execFile", command: "executable.path", contract: "locator-result", reason: "resolved GitHub CLI" },
  ],
  "src/main/update-runtime.ts": [
    { operation: "execFile", command: "executable", contract: "resolved-path-parameter", reason: "bounded probes of locator-selected Node and npm, and fixed OS env for child-runtime identity" },
  ],
  "src/main/voice-listener.ts": [
    { operation: "spawn", command: "executable", contract: "resolved-path-parameter", reason: "Electron supplies the absolute path to dist/native/voice-listener under its app root" },
  ],
  "src/server/claude-cli.ts": [
    { operation: "spawn", command: "executable.path", contract: "locator-result", reason: "resolved Claude CLI" },
  ],
  "src/server/extensions/pi-candidate.ts": [
    { operation: "execFile", command: "descriptor.command", contract: "current-runtime", reason: "bounded isolated Pi extension load through the shared Node or Electron runtime resolver" },
  ],
  "src/server/executables/locator.ts": [
    { operation: "spawn", command: "shell", contract: "bootstrap-login-shell", reason: "bounded shell probe that constructs the locator snapshot" },
  ],
  "src/server/git/patch-prefix.ts": [
    { operation: "spawn", command: "executable.path", contract: "locator-result", reason: "checkout verification streams a bounded patch from the locator-selected Git executable" },
  ],
  "src/server/git/worktree-activity.ts": [
    { operation: "spawn", command: "launch.command", contract: "locator-result", reason: "resolved Git stream reader wrapped with macOS background QoS when available" },
  ],
  "src/server/platform/background-qos.ts": [
    { operation: "spawnSync", command: "executable", contract: "fixed-os-utility", reason: "per-tier macOS capability probe verifying the requested taskpolicy mode is permitted before launch" },
  ],
  "src/server/recovery/return.ts": [
    { operation: "spawn", command: "command", contract: "fixed-os-utility", reason: "fixed shell gate holds a managed checkout removal until its process group is durably recorded, then execs the locator-selected Git" },
  ],
  "src/server/sdk/spawn-child.ts": [
    { operation: "spawn", command: "launch.command", contract: "resolved-path-parameter", reason: "untracked SDK launch of the harness-resolved executable with macOS utility QoS when available" },
    { operation: "spawn", command: "command", contract: "fixed-os-utility", reason: "fixed launch shell waits for durable child registration before executing the resolved SDK binary with macOS utility QoS when available" },
  ],
  "src/server/harness/pi/model-catalog.ts": [
    { operation: "spawn", command: "executable", contract: "resolved-path-parameter", reason: "Pi path resolved before catalog discovery" },
  ],
  "src/server/keep-awake.ts": [
    { operation: "spawn", command: "bin", contract: "test-provider", reason: "explicit fake provider retained for Linux-safe integration coverage" },
  ],
  "src/server/llm/codex.ts": [
    { operation: "spawn", command: "executable.path", contract: "locator-result", reason: "resolved Codex CLI" },
  ],
  "src/server/llm/gemini-agy.ts": [
    { operation: "spawn", command: "executable.path", contract: "locator-result", reason: "resolved Antigravity CLI for one-shot agy acp offline calls" },
  ],
  "src/server/mission-mcp.ts": [
    { operation: "spawn", command: "descriptor.command", contract: "current-runtime", reason: "absolute Node or Electron runtime recorded in the MCP descriptor" },
  ],
  "src/server/process-inspection/posix.ts": [
    { operation: "execFileSync", command: "executable.path", contract: "locator-result", reason: "bounded synchronous process-status read for check start identity and Pi generation leases" },
  ],
  "src/server/residents/mcp-catalog.ts": [
    { operation: "execFile", command: "executable", contract: "resolved-path-parameter", reason: "Codex path resolved by the locator, listing MCP auth status read-only in a neutral directory" },
  ],
  "src/server/residents/mcp-launcher.ts": [
    { operation: "spawn", command: "runtime.command", contract: "operator-command", reason: "the operator's MCP server command, from the run's daemon-private snapshot, started by the scoped launcher with its own secrets" },
  ],
  "src/server/terminal/resume-guard.ts": [
    { operation: "spawnSync", command: "executable", contract: "fixed-os-utility", reason: "fixed shell probes the final argument size with an empty environment before dispatch chooses a shaped prompt" },
    { operation: "spawn", command: "executable", contract: "resolved-path-parameter", reason: "prepared terminal agent executable or the fixed shell interpreter for an executable text shim" },
  ],
  "src/server/session-files.ts": [
    { operation: "execFile", command: "executable.path", contract: "locator-result", reason: "resolved Git file reader" },
  ],
  "src/server/shaping/transports/command.ts": [
    { operation: "spawn", command: "executable.path", contract: "locator-result", reason: "an operator-configured command shaper, resolved through the locator and spawned without a shell in its own process group, killed at its timeout" },
  ],
  "src/server/shaping/transports/group-stdio.ts": [
    { operation: "spawn", command: "executable", contract: "resolved-path-parameter", reason: "a stdio MCP shaper's server, resolved through the locator by the mcp transport and spawned without a shell in its own process group, stopped with its group when the run ends" },
  ],
  "src/server/terminal/herdr-desktop-client.ts": [
    { operation: "spawn", command: "executable", contract: "resolved-path-parameter", reason: "Herdr Desktop path resolved by the catalog-backed bin spec; spawned bare, detached and unreferenced so the window it raises or opens never belongs to the daemon" },
  ],
  "src/server/terminal/herdr-client.ts": [
    { operation: "spawn", command: "executable", contract: "resolved-path-parameter", reason: "Herdr path resolved by the catalog-backed status probe before server startup" },
  ],
  "src/server/util/exec.ts": [
    { operation: "execFile", command: "resolved", contract: "locator-result", reason: "shared locator-backed execution primitive" },
    { operation: "spawn", command: "executable.path", contract: "locator-result", reason: "the streaming sibling of the primitive above: resolved through the same locator, in its own process group so a cancelled clone stops gh and the git it started" },
  ],
  "src/server/voice-practice/agent.ts": [
    { operation: "spawn", command: "descriptor.command", contract: "current-runtime", reason: "the scripted practice agent starts Mission Control's MCP server from the absolute Node or Electron runtime the daemon recorded in its MCP descriptor" },
  ],
  "src/server/voice/macos-supervisor.ts": [
    { operation: "execFileSync", command: "command", contract: "fixed-os-utility", reason: "Only the macOS process table can establish that no listener executable remains during recovery." },
  ],
  "src/server/voice/synthesizer.ts": [
    { operation: "fork", command: "speechHelperPath()", contract: "current-runtime", reason: "bundled speech helper uses the owned Node runtime and private IPC" },
  ],
  "src/server/voice/supervised-listener.ts": [
    { operation: "spawn", command: "command", contract: "fixed-os-utility", reason: "the voice supervisor starts its child through the pinned platform filesystem sandbox before granting playback authority" },
  ],
  "src/server/util/git-tree.ts": [
    { operation: "spawn", command: "executable.path", contract: "locator-result", reason: "resolved Git blob prefix reader (`gitBlobPrefix`): the standards reader's evidence-commit documents and the agent setup check's AGENTS.md link target, read offline when asked, stopped at its byte limit, deadline or caller's signal" },
  ],
  "src/server/util/git.ts": [
    { operation: "spawnSync", command: "executable.path", contract: "locator-result", reason: "the module's one bounded synchronous Git call: the bare-config parser for repository identity (cached for configs without includes), branch ancestry, and remote URLs as Git decodes them" },
  ],
  "src/server/discovery/hook-origin.ts": [
    { operation: "spawnSync", command: "executable.path", contract: "locator-result", reason: "the daemon reads one process's parent and argv through the located ps, only when a hook's pane key and conversation id found no session, to find which agent process the hook came from" },
  ],
  "src/server/util/remove-tree.ts": [
    { operation: "spawn", command: "executable", contract: "fixed-os-utility", reason: "recursive deletes of operator trees through the pinned /bin/rm, which has no Electron asar layer; never a PATH search" },
  ],
  "src/server/workflows/checkout-revision.ts": [
    { operation: "execFileSync", command: "gitPath", contract: "resolved-path-parameter", reason: "bounded capture and publication revision reads using Git resolved by the caller" },
  ],
  "src/server/workflows/repository-artifact/git.ts": [
    { operation: "execFile", command: "launch.command", contract: "resolved-path-parameter", reason: "locator-resolved Git reads checkout metadata with closed arguments under macOS background QoS when available" },
    { operation: "spawn", command: "launch.command", contract: "resolved-path-parameter", reason: "locator-resolved Git streams bounded index and untracked path records under macOS background QoS when available" },
    { operation: "spawn", command: "launch.command", contract: "resolved-path-parameter", reason: "the same Git reads literal object ids through a private batch wrapper under macOS background QoS when available" },
  ],
  "src/server/workflows/persona-workload/claude-refresh.ts": [
    { operation: "spawn", command: "executable.path", contract: "locator-result", reason: "Local Inspector runs the located Claude Code CLI for one bounded login status check with closed input and discarded output" },
  ],
  "src/server/workflows/persona-workload/gemini-agy-provider.ts": [
    { operation: "execFile", command: "executable", contract: "resolved-path-parameter", reason: "locator-resolved Antigravity CLI verifies its version floor and paid login billing status under the workload's confined environment" },
    { operation: "spawn", command: "executable", contract: "resolved-path-parameter", reason: "locator-resolved Antigravity CLI runs one isolated `agy acp --disable-telemetry` Local Inspector workload with a private `--gemini-dir`" },
  ],
  "src/server/workflows/persona-workload/git.ts": [
    { operation: "spawn", command: "launch.command", contract: "resolved-path-parameter", reason: "bounded streaming inventory in the same isolated Git view under macOS background QoS when available" },
    { operation: "execFile", command: "launch.command", contract: "resolved-path-parameter", reason: "injected locator-resolved Git reads closed argv against a verified sparse view through a private bare wrapper under macOS background QoS when available" },
  ],
  "src/server/workflows/persona-workload/node-runtime.ts": [
    { operation: "execFile", command: "runtime.command", contract: "current-runtime", reason: "the repository reviewer starts Mission Control's own runtime once, with only the confined PATH and its run-as-Node variable, before leasing a checkout" },
  ],
  "src/server/workflows/persona-workload/providers.ts": [
    { operation: "execFile", command: "executable", contract: "resolved-path-parameter", reason: "injected locator-resolved provider CLI verifies its build and isolated MCP inventory before one SDK workload" },
  ],
  "src/server/workflows/check-spawn.ts": [
    { operation: "spawn", command: "launch.command", contract: "operator-command", reason: "current runtime supervising operator-authored Workflow argv under macOS background QoS when available" },
  ],
  "src/server/worktrees/claim.ts": [
    { operation: "spawn", command: "executable.path", contract: "locator-result", reason: "operator-authored dependency claim step, resolved through the locator and streamed into a bounded tail in its own process group" },
  ],
};

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (entry.isFile() && path.endsWith(".ts")) files.push(path);
  }
  return files;
}

function moduleName(node: ts.ImportDeclaration): string | null {
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : null;
}

function externalCalls(file: string, source: string): {
  childProcess: ExternalCall[];
  sharedRun: ExternalCall[];
} {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const childBindings = new Map<string, string>();
  const childNamespaces = new Set<string>();
  const runBindings = new Set<string>();
  const runNamespaces = new Set<string>();

  for (const statement of tree.statements) {
    if (ts.isImportDeclaration(statement)) {
      const importedFrom = moduleName(statement);
      if (!importedFrom) continue;
      const clause = statement.importClause;
      if (clause?.name) {
        if (importedFrom === "node:child_process") childNamespaces.add(clause.name.text);
        if (/(?:^|\/)util\/exec\.ts$/.test(importedFrom)) runNamespaces.add(clause.name.text);
      }
      const bindings = clause?.namedBindings;
      if (!bindings) continue;
      if (ts.isNamespaceImport(bindings)) {
        if (importedFrom === "node:child_process") childNamespaces.add(bindings.name.text);
        if (/(?:^|\/)util\/exec\.ts$/.test(importedFrom)) runNamespaces.add(bindings.name.text);
        continue;
      }
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        const importedName = element.propertyName?.text ?? element.name.text;
        if (importedFrom === "node:child_process" && CHILD_PROCESS_METHODS.has(importedName)) {
          childBindings.set(element.name.text, importedName);
        }
        if (/(?:^|\/)util\/exec\.ts$/.test(importedFrom) && importedName === "run") {
          runBindings.add(element.name.text);
        }
      }
    }
  }

  function registerRequire(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer
      && ts.isCallExpression(node.initializer)
      && ts.isIdentifier(node.initializer.expression)
      && node.initializer.expression.text === "require"
      && node.initializer.arguments.length === 1
      && ts.isStringLiteral(node.initializer.arguments[0]!)
      && node.initializer.arguments[0]!.text === "node:child_process"
    ) {
      childNamespaces.add(node.name.text);
    }
    ts.forEachChild(node, registerRequire);
  }
  registerRequire(tree);

  const childProcess: ExternalCall[] = [];
  const sharedRun: ExternalCall[] = [];
  function record(target: ExternalCall[], operation: string, node: ts.CallExpression): void {
    const command = node.arguments[0]?.getText(tree) ?? "<missing>";
    const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
    target.push({ operation, command, line });
  }
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression)) {
        const childOperation = childBindings.get(node.expression.text);
        if (childOperation) record(childProcess, childOperation, node);
        if (runBindings.has(node.expression.text)) record(sharedRun, "run", node);
      } else if (
        ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)
      ) {
        const owner = node.expression.expression.text;
        const operation = node.expression.name.text;
        if (childNamespaces.has(owner) && CHILD_PROCESS_METHODS.has(operation)) {
          record(childProcess, operation, node);
        }
        if (runNamespaces.has(owner) && operation === "run") record(sharedRun, operation, node);
      } else if (
        ts.isElementAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)
        && node.expression.argumentExpression
        && ts.isStringLiteral(node.expression.argumentExpression)
      ) {
        const owner = node.expression.expression.text;
        const operation = node.expression.argumentExpression.text;
        if (childNamespaces.has(owner) && CHILD_PROCESS_METHODS.has(operation)) {
          record(childProcess, operation, node);
        }
        if (runNamespaces.has(owner) && operation === "run") record(sharedRun, operation, node);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return { childProcess, sharedRun };
}

function literalCommand(expression: string): string | null {
  if (expression.length < 2) return null;
  const quote = expression[0];
  return (quote === '"' || quote === "'" || quote === "`") && expression.at(-1) === quote
    ? expression.slice(1, -1)
    : null;
}

function boundarySignature(
  file: string,
  call: Pick<ExternalCall, "operation" | "command">,
): string {
  return `${file} ${call.operation}(${call.command})`;
}

function validBoundaryCommand(boundary: ChildProcessBoundary): boolean {
  switch (boundary.contract) {
    case "bootstrap-login-shell":
      return boundary.command === "shell";
    case "current-runtime":
      return ["descriptor.command", "runtime.command", "request.node", "process.execPath"].includes(boundary.command)
        || (boundary.operation === "fork" && ["options.worker", "speechHelperPath()"].includes(boundary.command));
    // A path the catalog pins rather than finds. It is still read out of `FIXED_OS_EXECUTABLES`
    // into a variable, so a literal never reaches the call and the declaration above names the
    // one reason a fixed utility is invoked directly.
    case "fixed-os-utility":
      return ["executable", "command"].includes(boundary.command);
    case "locator-result":
      return ["executable.path", "command.path", "resolved", "launch.command"].includes(boundary.command);
    case "verified-migration-source":
      return boundary.command === 'join(plan.source, "Contents/MacOS/Mission Control")';
    case "operator-command":
      return ["runtime.command", "executable", "launch.command"].includes(boundary.command);
    case "resolved-path-parameter":
      return ["executable", "options.command", "gitPath", "launch.command"].includes(boundary.command);
    case "test-provider":
      return boundary.command === "bin";
  }
}

test("every executable id has exactly one complete catalog declaration", () => {
  assert.deepEqual(Object.keys(EXECUTABLE_SPECS).sort(), [...EXECUTABLE_IDS].sort());
  for (const id of EXECUTABLE_IDS) {
    const spec = EXECUTABLE_SPECS[id];
    if (id === "gemini") {
      assert.equal(spec, null);
      continue;
    }
    assert.ok(spec, `${id} declaration`);
    assert.equal(spec.id, id);
    assert.ok(spec.label.trim(), `${id} label`);
    assert.match(spec.command, /^[^/\\\s]+$/, `${id} command`);
    assert.ok(spec.overrideEnv === null || /^[A-Z0-9_]+$/.test(spec.overrideEnv), `${id} override`);
  }
});

test("literal external commands are declared or fixed absolute OS utilities", () => {
  const declared = new Set(Object.values(EXECUTABLE_SPECS).flatMap((spec) => spec ? [spec.command] : []));
  const fixed = new Set<string>(Object.values(FIXED_OS_EXECUTABLES));
  const problems: string[] = [];
  for (const file of sourceFiles(join(ROOT, "src"))) {
    const source = readFileSync(file, "utf8");
    const calls = externalCalls(relative(ROOT, file), source);
    for (const call of [...calls.childProcess, ...calls.sharedRun]) {
      const command = literalCommand(call.command);
      if (!command) continue;
      if (declared.has(command) || fixed.has(command)) continue;
      problems.push(`${relative(ROOT, file)}:${call.line} invokes undeclared ${command}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("the child-process scanner follows import aliases and namespace calls", () => {
  const calls = externalCalls(
    "fixture.ts",
    [
      'import { spawn as nodeSpawn } from "node:child_process";',
      'import * as cp from "node:child_process";',
      'import childProcess from "node:child_process";',
      'const required = require("node:child_process");',
      "// executable-contract: comments grant no exemption",
      'nodeSpawn("aliased-tool", []);',
      'cp.spawn("namespaced-tool", []);',
      'childProcess["spawn"]("default-import-tool", []);',
      'required.spawn("required-tool", []);',
    ].join("\n"),
  );
  assert.deepEqual(
    calls.childProcess.map(({ operation, command }) => ({ operation, command })),
    [
      { operation: "spawn", command: '"aliased-tool"' },
      { operation: "spawn", command: '"namespaced-tool"' },
      { operation: "spawn", command: '"default-import-tool"' },
      { operation: "spawn", command: '"required-tool"' },
    ],
  );
});

test("every direct child-process call matches one structured executable boundary", () => {
  const observed: string[] = [];
  for (const file of sourceFiles(join(ROOT, "src"))) {
    const name = relative(ROOT, file);
    const source = readFileSync(file, "utf8");
    for (const call of externalCalls(name, source).childProcess) {
      observed.push(boundarySignature(name, call));
    }
  }
  const declared = Object.entries(CHILD_PROCESS_BOUNDARIES).flatMap(([file, boundaries]) =>
    boundaries.map((boundary) => {
      assert.ok(boundary.reason.trim(), `${file} ${boundary.operation}(${boundary.command}) needs a reason`);
      assert.equal(
        validBoundaryCommand(boundary),
        true,
        `${file} ${boundary.operation}(${boundary.command}) does not match ${boundary.contract}`,
      );
      return boundarySignature(file, boundary);
    }));
  assert.deepEqual(observed.sort(), declared.sort());
});

test("Atlassian CLI has its own append-only identity and OAuth binary override", () => {
  assert.equal(EXECUTABLE_IDS[26], "acli");
  assert.deepEqual(
    [EXECUTABLE_SPECS.acli.id, EXECUTABLE_SPECS.acli.label, EXECUTABLE_SPECS.acli.command, EXECUTABLE_SPECS.acli.overrideEnv],
    ["acli", "Atlassian CLI", "acli", "ACLI_BIN"],
  );
});
