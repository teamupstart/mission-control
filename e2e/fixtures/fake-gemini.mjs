#!/usr/bin/env node
/**
 * Stand-in for the `gemini` CLI binary, so the browser suite spends zero model tokens
 * and never reaches Google's APIs or the operator's real `~/.gemini`.
 *
 * Accepts `--version` for Setup and prompt-free model catalog discovery. Records every
 * invocation under `MC_E2E_RECORD_DIR/gemini/`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const recordDir = process.env.MC_E2E_RECORD_DIR;
if (recordDir) {
  const dir = join(recordDir, "gemini");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `invocation-${Date.now()}-${process.pid}.json`),
    JSON.stringify({ argv, cwd: process.cwd(), envHome: process.env.GEMINI_CLI_HOME ?? null }, null, 2),
  );
}

if (argv.length === 1 && argv[0] === "--version") {
  process.stdout.write("0.25.0-e2e-mock\n", () => process.exit(0));
} else {
  process.stderr.write(`fake-gemini: refusing unexpected invocation: ${JSON.stringify(argv)}\n`);
  process.exit(64);
}
