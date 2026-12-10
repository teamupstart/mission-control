#!/usr/bin/env node
// A status-only stand-in for Google's Antigravity CLI (`agy`), for the Setup spec alone.
//
// It answers the two read-only commands Setup runs, in the shapes measured on agy 1.5.25, and
// refuses everything else: it speaks no ACP and sends no prompt. A spec points the daemon at it
// through `MISSION_AGY_BIN` and flips the sign-in by writing `fake-agy-state.json` in the
// record directory. Phase 3 of the Antigravity migration replaces it with the full
// `fake-agy.mjs`.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const dir = process.env.MC_E2E_RECORD_DIR;
if (dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `agy-${Date.now()}-${process.pid}.json`), JSON.stringify({ argv }));
}
const stateFile = dir ? join(dir, "fake-agy-state.json") : null;
const state = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};

if (argv.length === 1 && argv[0] === "--version") {
  process.stdout.write("1.5.25\n");
} else if (argv.length === 2 && argv[0] === "usage" && argv[1] === "--json") {
  if (state.signedIn) {
    process.stdout.write(`${JSON.stringify({
      conversation_id: "",
      status: "SUCCESS",
      response: "Gemini Models\tWeekly Limit Remaining\t42%\t2026-12-13T20:07:43Z\n",
      command: {
        name: "usage",
        data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", name: "Weekly Limit Remaining", remaining_fraction: 0.42 }] }] },
      },
    })}\n`);
  } else {
    process.stdout.write("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n");
    process.exitCode = 1;
  }
} else {
  process.stderr.write(`fake-agy-status answers only --version and usage --json, not: ${argv.join(" ")}\n`);
  process.exitCode = 2;
}
