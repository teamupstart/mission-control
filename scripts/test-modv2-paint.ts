// Paints the v2 mod's agent setup row (`src/modv2/hooks/repo-setup*.ts`) in a real Claude Code
// terminal and checks what a person sees at the widths around each of its wrapping boundaries.
// `npm run test:modv2` runs the engine tests, which see the tree the mod drew but not where it
// lands on screen; this sees the screen.
//
// Opt-in and local only, as `npm run test:modv2` is: it skips with a message when the `claude` CLI or
// `tmux` is not installed, so it is not part of `npm test` and CI never runs it. It starts your own
// signed-in Claude Code, from this checkout, with the built mod loaded by `--plugin-dir`, in a
// private tmux server it removes afterwards. No prompt is sent, so no model tokens are spent. The
// mod talks only to a loopback fake daemon (`test/helpers/home-dispatch-fakes.ts`), never to your
// Mission Control, whose state it does not touch.
//
// Each case reads the band's width from the banner Claude Code painted, asks the row model where
// the row wraps at that width, and checks the painted rows against it: the daemon's line whole
// (wrapped, never clipped), every label in full, and each button on the row the model put it. A last
// case types a real `/clear` and checks the row leaves and does not come back with the new session.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CANNED_REGISTRATION_WITH_REPO_SETUP,
  FAKE_TOKEN,
  createFakeDaemon,
} from "../test/helpers/home-dispatch-fakes.ts";
import { besideColumns, packButtons, repoSetupRowModel, ROW_INDENT } from "../src/modv2/hooks/repo-setup-row.ts";
import { bandWidth, rowCleared, waitForPaint, waitForScreen } from "./modv2-paint-screen.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PLUGIN_DIR = resolve(ROOT, "dist/modv2/mission-controller");
/** Claude Code keeps five columns at the band's right end for its `[-]` (the AbovePrompt band's `bodyColumns`). */
const BAND_MARGIN = 5;
/** How long one start may take to paint the row. */
const PAINT_DEADLINE_MS = 90_000;

const has = (command: string): boolean => spawnSync(command, ["-V"], { stdio: "ignore" }).status === 0
  || spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0;

if (!has("claude") || !has("tmux")) {
  console.log("[test:modv2:paint] claude or tmux is not installed; skipping the real-terminal paint check");
  process.exit(0);
}

// An installed v2 (from `mctl setup`) shares the built copy's name, so Claude Code would load one or the
// other; the check paints only the built copy, in an isolated configuration (docs/headless-mode.md).
const installed = spawnSync("claude", ["plugin", "list"], { encoding: "utf8" }).stdout ?? "";
if (/\bmission-controller@/.test(installed)) {
  console.error("[test:modv2:paint] mission-controller is installed in this Claude Code configuration, and the built copy shares its name. Run it in an isolated one, for example: CLAUDE_CONFIG_DIR=\"$(mktemp -d)\" npm run test:modv2:paint (sign in there once).");
  process.exit(1);
}

const build = spawnSync(process.execPath, ["--import", "tsx", "scripts/build-modv2.ts"], { cwd: ROOT, stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);

const block = CANNED_REGISTRATION_WITH_REPO_SETUP.repoSetup!;
const sample = repoSetupRowModel(block, 200);
const labels = sample.buttons.map((button) => button.label);
const painted = (label: string): string => `[ ${label} ]`;
/** The narrowest band holding the line and all three buttons side by side. */
const beside = besideColumns(sample.line, labels);
/** The narrowest band holding the three buttons on one line. */
const buttonsFit = ROW_INDENT + packButtons(sample.buttons, Number.MAX_SAFE_INTEGER)[0]!.reduce((sum, b, i) => sum + (i ? 2 : 0) + painted(b.label).length, 0);

/** Terminal widths: each boundary, one column under it, and a band narrower than the line. */
const CASES = [
  { name: "the line and all three buttons fit side by side", width: beside + BAND_MARGIN },
  { name: "one column under that: all three buttons go under the line together", width: beside - 1 + BAND_MARGIN },
  { name: "the narrowest band where the three buttons still share a line", width: buttonsFit + BAND_MARGIN },
  { name: "one column under that: Never wraps", width: buttonsFit - 1 + BAND_MARGIN },
  { name: "narrower than the line: the line wraps whole, each button on its own line", width: 50 },
];

/**
 * What the started Claude Code must not inherit from whatever launched this check: its own session's
 * identity (`CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_ID`, a child-session or messaging socket),
 * which makes the new one register as something other than a person's interactive start, and the
 * caller's Mission Control coordinates, which the fake daemon's replace. How Claude Code signs in
 * and which provider it uses stay as they are (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`
 * and the like), so a person who signs in that way still gets a working Claude Code.
 */
const INHERITED_SESSION = /^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_AGENT_SDK_|CLAUDE_PID$|CLAUDE_EFFORT$|MISSION_|FLEET_|HARNESS_)/;
const KEPT_AUTH = /^CLAUDE_CODE_(OAUTH_|USE_|SKIP_[A-Z_]+_AUTH$|API_KEY_|CLIENT_)/;
const unsetInherited = (): string[] =>
  Object.keys(process.env).filter((name) => INHERITED_SESSION.test(name) && !KEPT_AUTH.test(name)).flatMap((name) => ["-u", name]);

const tmux = (...args: string[]) => spawnSync("tmux", ["-S", SOCKET, "-f", "/dev/null", ...args], { encoding: "utf8" });

/** Starts Claude Code in its own tmux session, `width` columns wide, talking to the fake daemon. */
function startClaude(session: string, width: number, port: number): void {
  tmux("kill-session", "-t", session);
  const started = tmux("new-session", "-d", "-s", session, "-x", String(width), "-y", "50", "-c", ROOT,
    "env", ...unsetInherited(),
    `MISSION_PORT=${port}`, `MISSION_API_TOKEN=${FAKE_TOKEN}`,
    "claude", "--plugin-dir", PLUGIN_DIR);
  if (started.status !== 0) throw new Error(`tmux could not start Claude Code: ${started.stderr.trim()}`);
}

const capture = (session: string) => () => tmux("capture-pane", "-t", session, "-p").stdout;
const pause = () => sleep(1000);

/** The screen as painted, waiting until the banner and the row's last button have drawn and the screen holds still. */
async function paint(width: number, port: number): Promise<string[]> {
  const session = `w${width}`;
  startClaude(session, width, port);
  try {
    return await waitForPaint({ capture: capture(session), lastButton: painted(labels.at(-1)!), deadlineMs: PAINT_DEADLINE_MS, pause });
  } finally {
    tmux("kill-session", "-t", session);
  }
}

/** The session ids the mod has registered with the fake daemon, in order. */
const registered = (): string[] => daemon.requests
  .filter((request) => request.method === "POST" && request.path === "/dispatch/sessions")
  .map((request) => (request.body as { sessionId: string }).sessionId);

/**
 * A real `/clear`, which raises Claude Code's own `session.load` and binds a new session: the row
 * leaves, and stays gone although the new session's registration carries the block again. The
 * engine kit cannot bind a session (`src/modv2/engine-tests/repo-setup.test.ts`), so this is where
 * the swap that succeeds is checked. `/clear` is a local command: nothing is sent to the model.
 */
async function clearCase(port: number): Promise<{ problems: string[]; swapped: string }> {
  const session = "clear";
  const lastButton = painted(labels.at(-1)!);
  const lineText = `${block.repoName} is not set up for agents`;
  startClaude(session, CASES[0]!.width, port);
  try {
    await waitForPaint({ capture: capture(session), lastButton, deadlineMs: PAINT_DEADLINE_MS, pause });
    const before = new Set(registered());
    tmux("send-keys", "-t", session, "-l", "/clear");
    await sleep(500);
    tmux("send-keys", "-t", session, "Enter");
    const newSession = () => registered().some((id) => !before.has(id));
    const ids = () => [...new Set(registered())];
    await waitForScreen({
      capture: capture(session),
      ready: (now, previous) => newSession() && rowCleared(now, previous, lineText, lastButton),
      what: "after /clear, a new session was not registered with the row gone and the banner back",
      deadlineMs: PAINT_DEADLINE_MS,
      pause,
    });
    const swapped = `${[...before].at(-1)} -> ${ids().filter((id) => !before.has(id)).join(", ")}`;
    // The new session's registration answered with the block: the row must not come back from it.
    for (let second = 0; second < 5; second += 1) {
      await pause();
      const screen = capture(session)();
      if (screen.includes(lineText) || screen.includes(lastButton)) return { problems: [`the row painted again after /clear:\n${screen}`], swapped };
    }
    return { problems: [], swapped };
  } finally {
    tmux("kill-session", "-t", session);
  }
}

/** The painted rows of the setup row: from the line's first row to the row of its last button. */
function rowLines(screen: string[]): string[] {
  const first = screen.findIndex((line) => line.includes(block.repoName) && line.includes("is not set up"));
  const last = screen.findIndex((line) => line.includes(painted(labels.at(-1)!)));
  if (first < 0 || last < first) throw new Error("the setup row was not found on the screen");
  return screen.slice(first, last + 1).map((line) => line.trimEnd());
}

function check(rows: string[], band: number): string[] {
  const problems: string[] = [];
  const model = repoSetupRowModel(block, band);
  const text = rows.join(" ").replace(/\s+/g, " ").trim();
  if (!text.includes(model.line)) problems.push(`the daemon's line is not painted whole: ${JSON.stringify(model.line)}`);
  if (rows.some((row) => row.includes("…"))) problems.push("something was clipped with an ellipsis");
  for (const label of labels) if (!text.includes(painted(label))) problems.push(`the label ${JSON.stringify(label)} is not painted in full`);
  // Each button's row: beside puts all three on the line's last row; under puts each model line on its own row after it.
  const rowOf = (label: string) => rows.findIndex((row) => row.includes(painted(label)));
  const lineRows = rows.findIndex((row) => row.includes(painted(labels[0]!)));
  if (model.layout === "beside") {
    if (rows.length !== 1) problems.push(`expected one painted row, got ${rows.length}`);
  } else {
    const lineEnd = rows.findIndex((row) => row.includes(model.line.split(" ").at(-1)!));
    model.buttonLines.forEach((line, index) => {
      for (const button of line) {
        const at = rowOf(button.label);
        if (at !== lineEnd + 1 + index) problems.push(`${JSON.stringify(button.label)} painted on row ${at}, expected row ${lineEnd + 1 + index}`);
      }
    });
    if (lineRows <= lineEnd) problems.push("a button was painted beside the line where the model put them under it");
  }
  return problems;
}

/**
 * The private tmux server's socket, in a folder of its own that the run removes, so nothing is left
 * behind. Under `/tmp`, not `os.tmpdir()`: a Unix socket's path is capped (104 bytes on macOS), and
 * `TMPDIR` can be a long nested folder (a test worker's), where tmux cannot bind and every call fails.
 */
const SOCKET_DIR = mkdtempSync(join("/tmp", "mc-modv2-paint-"));
const SOCKET = join(SOCKET_DIR, "tmux.sock");
const daemon = createFakeDaemon({
  routes: {
    // A new interactive session in a repository that needs setup, with no start menu in the way.
    "POST /dispatch/sessions": (request) => ({
      body: { ...CANNED_REGISTRATION_WITH_REPO_SETUP, offerLauncher: false, launcherMenu: false, sessionId: (request.body as { sessionId: string }).sessionId },
    }),
  },
});
let failed = 0;
try {
  const { port } = await daemon.listen();
  for (const testCase of CASES) {
    try {
      const screen = await paint(testCase.width, port);
      const band = bandWidth(screen);
      const rows = rowLines(screen);
      const problems = check(rows, band);
      // A case is about its boundary: a band of another width would test some other layout.
      if (band !== testCase.width - BAND_MARGIN) problems.unshift(`the band painted ${band} columns, not the ${testCase.width - BAND_MARGIN} this case is about`);
      const shown = rows.map((row) => `    |${row}|`).join("\n");
      if (problems.length === 0) {
        console.log(`(pass) ${testCase.name} [terminal ${testCase.width}, band ${band}]\n${shown}`);
      } else {
        failed += 1;
        console.log(`(fail) ${testCase.name} [terminal ${testCase.width}, band ${band}]\n${shown}\n${problems.map((p) => `  ${p}`).join("\n")}`);
      }
    } catch (error) {
      failed += 1;
      console.log(`(fail) ${testCase.name} [terminal ${testCase.width}]\n  ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const clearName = "a /clear binds a new session: the row leaves, and the new session's registration, block and all, does not bring it back";
  try {
    const { problems, swapped } = await clearCase(port);
    if (problems.length === 0) {
      console.log(`(pass) ${clearName} [terminal ${CASES[0]!.width}, session ${swapped}]`);
    } else {
      failed += 1;
      console.log(`(fail) ${clearName}\n${problems.map((p) => `  ${p}`).join("\n")}`);
    }
  } catch (error) {
    failed += 1;
    console.log(`(fail) ${clearName}\n  ${error instanceof Error ? error.message : String(error)}`);
  }
} finally {
  tmux("kill-server");
  await daemon.close();
  rmSync(SOCKET_DIR, { recursive: true, force: true });
}
console.log(`\n ${CASES.length + 1 - failed} pass\n ${failed} fail`);
process.exitCode = failed === 0 ? 0 : 1;
