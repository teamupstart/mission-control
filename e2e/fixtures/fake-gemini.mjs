#!/usr/bin/env node
/**
 * Stand-in for the `gemini` CLI binary, so the browser suite spends zero model tokens
 * and never reaches Google's APIs or the operator's real `~/.gemini`.
 *
 * Accepts `--version` for Setup and prompt-free model catalog discovery, and the headless
 * one-shot shape Mission Control's offline runner uses (`-p "" --output-format json`, prompt on
 * stdin), which it answers with the CLI's JSON envelope. Records every invocation under
 * `MC_E2E_RECORD_DIR/gemini/`, with the prompt and the tool-lockdown settings it was handed for
 * a headless run.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const recordDir = process.env.MC_E2E_RECORD_DIR;

function record(extra) {
  if (!recordDir) return;
  const dir = join(recordDir, "gemini");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `invocation-${Date.now()}-${process.pid}.json`),
    JSON.stringify(
      { argv, cwd: process.cwd(), envHome: process.env.GEMINI_CLI_HOME ?? null, ...extra },
      null,
      2,
    ),
  );
}

/** The settings file the runner points the CLI at, read back so a spec can assert the lockdown. */
function systemSettings() {
  const path = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  if (!path) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return "unreadable";
  }
}

/** A canned reply per background job, recognised by the job's own prompt wording. */
function replyFor(prompt) {
  if (prompt.includes("You name coding tasks")) return JSON.stringify({ title: "Gemini Named This Task" });
  return "{}";
}

function readStdin() {
  return new Promise((resolve) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { text += chunk; });
    process.stdin.on("end", () => resolve(text));
  });
}

const flag = (name) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};

if (argv.length === 1 && argv[0] === "--version") {
  record({});
  process.stdout.write("0.25.0-e2e-mock\n", () => process.exit(0));
} else if (argv.includes("-p") && flag("--output-format") === "json") {
  const prompt = await readStdin();
  const model = flag("--model") ?? "gemini-2.5-flash";
  record({ prompt, model, systemSettings: systemSettings(), headless: process.env.MISSION_HEADLESS ?? null });
  const envelope = {
    session_id: `e2e-${process.pid}`,
    response: replyFor(prompt),
    stats: { models: { [model]: { tokens: { prompt: 120, candidates: 12, cached: 0, thoughts: 0 } } } },
  };
  process.stdout.write(JSON.stringify(envelope), () => process.exit(0));
} else {
  record({});
  process.stderr.write(`fake-gemini: refusing unexpected invocation: ${JSON.stringify(argv)}\n`);
  process.exit(64);
}
