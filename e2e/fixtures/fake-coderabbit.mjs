#!/usr/bin/env node
// Vendor-shaped local protocol fake. Never contacts CodeRabbit or a model provider.
import { appendFileSync, chmodSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const args = process.argv.slice(2);
let script = {};
try { script = JSON.parse(readFileSync(process.env.MC_E2E_CODERABBIT_SCRIPT, "utf8")); } catch { /* defaults */ }
if (process.env.MC_E2E_RECORD_DIR) appendFileSync(`${process.env.MC_E2E_RECORD_DIR}/coderabbit.jsonl`, JSON.stringify({ args, cwd: process.cwd(), home: process.env.HOME, autoUpdate: process.env.CODERABBIT_CLI_DISABLE_AUTO_UPDATE }) + "\n");
if (args[0] === "--version") { console.log(script.old ? "0.9.0" : script.reviewedFiles ? "0.9.2" : "0.9.1"); process.exit(0); }
// `authFails`: the status command itself breaks, which is not the same answer as signed out.
if (args[0] === "auth" && args[1] === "status" && script.authFails) { process.stderr.write("fake coderabbit: auth status crashed\n"); process.exit(1); }
if (args[0] === "auth" && args[1] === "status") {
 if (script.reviewFailure === "spawn") {
  const copy = process.env.MC_E2E_MUTABLE_CODERABBIT;
  if (copy !== process.argv[1]) throw new Error("The launch-failure fixture requires a per-test CLI copy");
  chmodSync(copy, 0o600);
 }
 console.log(JSON.stringify({ type: "status", phase: "auth", authenticated: !script.unauthenticated }));
 process.exit(0);
}
if (args[0] !== "review" || !args.includes("--agent") || args.includes("--use-credits")) { process.exit(1); }
if (script.reviewFailure === "empty") process.exit(1);
let reviewNumber = 0;
if (script.findingsOnFirstReview || script.connectionFailures) {
 const calls = readFileSync(`${process.env.MC_E2E_RECORD_DIR}/coderabbit.jsonl`, "utf8").trim().split("\n").map(line => JSON.parse(line));
 reviewNumber = calls.filter(call => call.args[0] === "review").length;
}
const emit = e => process.stdout.write(JSON.stringify(e) + "\n");
process.stderr.write("CodeRabbit diagnostic: deliberately not NDJSON\n");
emit({ type: "review_context", expectedDuration: "15 minutes" });
// `holdMs`: the review stays open that long, so a spec can act while it is still running.
if (script.holdMs) await new Promise(resolve => setTimeout(resolve, script.holdMs));
if (script.reviewFailure === "signal") process.kill(process.pid, "SIGTERM");
if (script.reviewFailure === "malformed" || script.reviewFailure === "truncated") {
 const output = script.reviewFailure === "malformed" ? "invalid JSON\n" : '{"type":"complete"';
 await new Promise(resolve => process.stdout.write(output, () => resolve()));
 process.exit(1);
}
const findings = script.longTitles ? Array.from({ length: 8 }, (_, i) => ({
 type: "finding", severity: "major", fileName: "README.md", title: `Finding ${i + 1}: ${"x".repeat(250)}`, comment: "Retain this complete finding",
})) : script.mode === "findings" && (!script.findingsOnFirstReview || reviewNumber === 1) ? [
 { type: "finding", severity: "major", fileName: "README.md", title: "Early retained finding", comment: "Verify the actual behavior before changing it", codegenInstructions: "Inspect the complete retained findings", suggestions: ["untrusted suggestion"], startLine: 1, endLine: 2 },
 { type: "finding", severity: "minor", fileName: "README.md", title: "Advisory retained finding", comment: "Keep this advisory too" },
] : [];
// Verified findings with caller-chosen severities, for gate-incomplete reviews (CLI 0.9.5).
if (script.verifiedSeverities) script.verifiedSeverities.forEach((severity, i) => findings.push({
 type: "finding", severity, fileName: "README.md", title: `Synthetic ${severity} verified finding ${i + 1}`, comment: `Synthetic ${severity} verified comment ${i + 1}`, startLine: 1, endLine: 1,
}));
// `unverified_finding` carries no severity. The CLI could not verify it against the code.
const unverified = Array.from({ length: script.unverified ?? 0 }, (_, i) => ({
 type: "unverified_finding", verificationUnavailable: true, fileName: "README.md", startLine: i + 1, endLine: i + 1, comment: `Synthetic unverified note ${i + 1}`,
}));
// A malformed record: its line range runs backwards, so Mission Control rejects it and counts it nowhere.
if (script.unverifiedBadRange && unverified[0]) Object.assign(unverified[0], { startLine: 5, endLine: 2 });
// `vendorNoise`: a verified-only stream that also carries prose and account-shaped data nobody approved.
if (script.vendorNoise) emit({ type: "future_event", account: { email: "Synthetic account data" } });
for (const finding of findings) emit(script.vendorNoise ? { ...finding, extraVendorField: "Synthetic extra prose", nested: { note: "Synthetic nested prose" } } : finding);
// `unverifiedEscapedType` writes the first record with a JSON-escaped type: a byte search for the literal
// misses it, but any JSON parser (Mission Control's included) decodes it to `unverified_finding`.
for (const [index, note] of unverified.entries()) {
 if (script.unverifiedEscapedType && index === 0) process.stdout.write(JSON.stringify(note).replace("unverified_finding", "unverified_f\\u0069nding") + "\n");
 else emit(note);
}
if (script.largeRaw) for (let i = 0; i < 40; i++) emit({ type: "future_additive_event", diagnostic: "x".repeat(60000) });
if (script.mode === "incomplete") { emit({ type: "error", errorType: "rate_limit", retryAfterSeconds: script.retryAfterSeconds ?? 60 }); process.exit(1); }
if (script.connectionFailures && reviewNumber <= script.connectionFailures) {
 emit({ type: "heartbeat", status: "reviewing" });
 emit({ type: "error", errorType: "connection", message: "Connection failed: WebSocket closed", recoverable: true,
  retryAfterSeconds: script.retryAfterSeconds ?? 0 });
 process.exit(1);
}
const threshold = args[args.indexOf("--gate") + 1];
const blocking = findings.filter(f => ["critical","major","minor","trivial","info"].indexOf(f.severity) <= ["critical","major","minor","trivial","info"].indexOf(threshold)).length;
// CLI 0.9.1 reports an unreviewed-file count. 0.9.2 dropped it for the list of reviewed files,
// which this fake derives from the pinned comparison it was asked to review.
const coverage = () => {
 if (script.omitCoverage) return {};
 if (!script.reviewedFiles) return { unreviewedFileCount: 0 };
 const base = args[args.indexOf("--base-commit") + 1];
 const files = execFileSync("git", ["diff", "--name-only", "--no-renames", "--diff-filter=d", "-z", base, "HEAD", "--"], { encoding: "utf8" }).split("\0").filter(Boolean);
 return { reviewedFiles: script.reviewedFiles === "missing-one" ? files.slice(1) : files };
};
// A gate-incomplete review: the review finished, but findings could not be verified.
// `unverifiedCountOnly` reports a count of unverified findings and an incomplete gate without sending any record.
const gateIncomplete = unverified.length > 0 || Boolean(script.unverifiedCountOnly);
emit({ type: "complete", status: script.mode === "no-change" ? "review_skipped" : "review_completed", findings: findings.length,
 ...(script.vendorNoise && !gateIncomplete ? { message: "Synthetic vendor message" } : {}),
 ...(gateIncomplete ? { message: "Review completed", unverifiedFindings: script.unverifiedCount ?? script.unverifiedCountOnly ?? unverified.length } : {}),
 gate: { threshold, status: gateIncomplete ? "incomplete" : blocking ? "blocked" : "passed", blockingFindings: blocking }, ...coverage(), outcome: script.outcome ?? "completed" });
// The real exit code for a gate-incomplete review is not retained by Mission Control, so it is scriptable.
process.exitCode = gateIncomplete ? script.unverifiedExit ?? 1 : blocking ? 2 : 0;
